/**
 * SubscriptionManager - Backend subscription coordinator
 * 
 * Manages backend WebSocket subscriptions and coordinates with the event bus.
 * Implements reference counting to ensure only one backend connection per event type
 * and automatic cleanup when no local subscribers remain.
 * Includes error handling with exponential backoff reconnection.
 */

import { EventType, SubscriptionError, EVENT_TYPES } from './eventTypes';
import { eventBus } from './eventBus';
import serverService from './server';
import { logSubscriptionEvent } from './subscriptionDebug';
import { subscriptionLogger } from './subscriptionLogger';

/**
 * Represents an active backend subscription
 */
export interface BackendSubscription {
  eventType: EventType;
  unsubscribe: () => void;
  subscriberCount: number;
}

/**
 * Internal subscription state
 */
interface SubscriptionState {
  eventType: EventType;
  subscriptionKey: string;
  backendUnsubscribe: (() => void) | null;
  localSubscriberCount: number;
  cleanupTimer: NodeJS.Timeout | null;
  isActive: boolean;
  subscriptionQuery: string;
  variables: Record<string, any>;
  transformer: (data: any) => any;
  reconnectAttempts: number;
  reconnectTimer: NodeJS.Timeout | null;
  maxReconnectAttempts: number;
  /** When the current backend stream was opened (ms epoch). */
  connectedAt: number;
}

/**
 * SubscriptionManager interface
 */
export interface SubscriptionManagerInterface {
  /**
   * Initialize a backend subscription for an event type
   * @param eventType - The event type to subscribe to (used to emit on the local event bus)
   * @param subscriptionQuery - GraphQL subscription query
   * @param variables - Variables for the subscription query
   * @param transformer - Function to transform backend data before emitting
   * @param subscriptionKey - Optional composite key distinguishing this
   *   backend subscription from others sharing the same eventType (e.g.
   *   `${eventType}:${projectId}`). Defaults to `eventType` when omitted,
   *   preserving one-subscription-per-eventType behaviour for callers that
   *   don't need per-entity distinction.
   */
  initializeSubscription(
    eventType: EventType,
    subscriptionQuery: string,
    variables: Record<string, any>,
    transformer: (data: any) => any,
    subscriptionKey?: string
  ): void;

  /**
   * Increment local subscriber count
   * @param eventType - The event type
   * @param subscriptionKey - Optional composite key (defaults to eventType)
   */
  addLocalSubscriber(eventType: EventType, subscriptionKey?: string): void;

  /**
   * Decrement local subscriber count and cleanup if needed
   * @param eventType - The event type
   * @param subscriptionKey - Optional composite key (defaults to eventType)
   */
  removeLocalSubscriber(eventType: EventType, subscriptionKey?: string): void;

  /**
   * Get active backend subscriptions
   * @returns Array of active backend subscriptions
   */
  getActiveSubscriptions(): BackendSubscription[];

  /**
   * Force cleanup of a subscription
   * @param eventType - The event type to cleanup
   * @param subscriptionKey - Optional composite key (defaults to eventType)
   */
  cleanupSubscription(eventType: EventType, subscriptionKey?: string): void;
}

/**
 * SubscriptionManager implementation
 * Singleton class that manages backend subscriptions
 */
class SubscriptionManager implements SubscriptionManagerInterface {
  private static instance: SubscriptionManager | null = null;
  // Keyed by composite subscriptionKey (defaults to eventType when the
  // caller omits one), NOT by eventType alone — several entities can share
  // one eventType (e.g. EVENT_TYPES.CONVERSATION, one backend subscription
  // per projectId) and must not collide on the same map entry.
  private subscriptions: Map<string, SubscriptionState>;
  private readonly CLEANUP_DEBOUNCE_MS = 1000; // 1 second debounce
  private readonly MAX_RECONNECT_ATTEMPTS = 5;
  private readonly INITIAL_RECONNECT_DELAY_MS = 1000; // 1 second
  private readonly MAX_RECONNECT_DELAY_MS = 30000; // 30 seconds
  // A stream that stayed up at least this long before the server ended it
  // (e.g. a membership-change invalidation) earns a fresh reconnect budget,
  // so a long session is not exhausted by occasional legitimate resubscribes
  // while a stream that dies at once still hits MAX_RECONNECT_ATTEMPTS.
  private readonly STABLE_CONNECTION_MS = 30000;

  private constructor() {
    this.subscriptions = new Map();
  }

  /**
   * Get the singleton instance
   */
  public static getInstance(): SubscriptionManager {
    if (!SubscriptionManager.instance) {
      SubscriptionManager.instance = new SubscriptionManager();
    }
    return SubscriptionManager.instance;
  }

  /**
   * Initialize a backend subscription for an event type
   * This sets up the WebSocket connection to AppSync and configures
   * the data transformation and emission to the local event bus.
   */
  public initializeSubscription(
    eventType: EventType,
    subscriptionQuery: string,
    variables: Record<string, any>,
    transformer: (data: any) => any,
    subscriptionKey: string = eventType
  ): void {
    // Check if subscription already exists for THIS composite key
    const existingState = this.subscriptions.get(subscriptionKey);
    if (existingState?.isActive) {
      // Subscription already initialized, just cancel any pending cleanup
      if (existingState.cleanupTimer) {
        clearTimeout(existingState.cleanupTimer);
        existingState.cleanupTimer = null;
      }
      return;
    }

    // Create the subscription with error handling
    this.createBackendSubscription(eventType, subscriptionQuery, variables, transformer, subscriptionKey);
  }

  /**
   * Create a backend subscription with error handling
   * Separated from initializeSubscription to allow reconnection
   */
  private createBackendSubscription(
    eventType: EventType,
    subscriptionQuery: string,
    variables: Record<string, any>,
    transformer: (data: any) => any,
    subscriptionKey: string = eventType
  ): void {
    try {
      // Wrap the subscription to catch errors
      let hasReceivedData = false;
      const errorOccurred = false;

      // Create new backend subscription with error handling
      const backendUnsubscribe = serverService.subscribe(
        subscriptionQuery,
        variables,
        (data: any) => {
          try {
            hasReceivedData = true;
            
            // Transform the data
            const transformedData = transformer(data);
            
            // Emit to local event bus if data is valid
            if (transformedData !== null && transformedData !== undefined) {
              eventBus.emit(eventType, transformedData);
              
              // Reset reconnect attempts on successful data reception
              const state = this.subscriptions.get(subscriptionKey);
              if (state) {
                // Track reconnection success if this was a reconnection
                if (state.reconnectAttempts > 0) {
                  subscriptionLogger.trackReconnectionSuccess(eventType);
                }
                state.reconnectAttempts = 0;
              }
            }
          } catch (error) {
            const state = this.subscriptions.get(subscriptionKey);
            const subscriberCount = state?.localSubscriberCount || 0;
            
            // Log error with production-safe logging (Requirement 7.5)
            subscriptionLogger.error(
              `Error processing subscription data for ${eventType}`,
              error as Error,
              { 
                eventType,
                subscriberCount,
              }
            );
            
            // Emit error event to local subscribers
            this.emitSubscriptionError(eventType, error as Error, state?.reconnectAttempts || 0, subscriptionKey);
          }
        },
        {
          onError: (error: unknown) => this.handleStreamError(subscriptionKey, error),
          onComplete: () => this.handleStreamComplete(subscriptionKey),
        }
      );

      // Monitor for connection errors by checking if we receive data
      // If no data is received within a reasonable time and the subscription is active,
      // we may need to handle connection issues
      const connectionCheckTimer = setTimeout(() => {
        if (!hasReceivedData && !errorOccurred) {
          const state = this.subscriptions.get(subscriptionKey);
          if (state?.isActive) {
            // Connection may have failed silently
            if (process.env.NODE_ENV === 'development') {
              console.warn(
                `[SubscriptionManager] No data received for ${eventType} after connection. This may indicate a connection issue.`
              );
            }
          }
        }
      }, 10000); // 10 second check

      // Get or create subscription state
      let state = this.subscriptions.get(subscriptionKey);
      
      if (!state) {
        // Create new state
        state = {
          eventType,
          subscriptionKey,
          backendUnsubscribe: () => {
            clearTimeout(connectionCheckTimer);
            backendUnsubscribe();
          },
          localSubscriberCount: 0,
          cleanupTimer: null,
          isActive: true,
          subscriptionQuery,
          variables,
          transformer,
          reconnectAttempts: 0,
          reconnectTimer: null,
          maxReconnectAttempts: this.MAX_RECONNECT_ATTEMPTS,
          connectedAt: Date.now(),
        };
        this.subscriptions.set(subscriptionKey, state);
      } else {
        // Update existing state
        state.backendUnsubscribe = () => {
          clearTimeout(connectionCheckTimer);
          backendUnsubscribe();
        };
        state.isActive = true;
        state.connectedAt = Date.now();
        state.subscriptionQuery = subscriptionQuery;
        state.variables = variables;
        state.transformer = transformer;
      }

      // Track connection created in metrics
      subscriptionLogger.trackConnectionCreated(eventType);

      // Log in development mode
      if (process.env.NODE_ENV === 'development') {
        console.log(`[SubscriptionManager] Initialized backend subscription for ${eventType}`);
      }

      // Log lifecycle event in verbose mode
      logSubscriptionEvent(
        `Backend subscription initialized for ${eventType}`,
        { subscriberCount: state.localSubscriberCount }
      );
    } catch (error) {
      const state = this.subscriptions.get(subscriptionKey);
      const subscriberCount = state?.localSubscriberCount || 0;
      
      // Log error with production-safe logging (Requirement 7.5)
      subscriptionLogger.error(
        `Failed to create backend subscription for ${eventType}`,
        error as Error,
        { 
          eventType,
          subscriberCount,
        }
      );
      
      // Emit error event
      this.emitSubscriptionError(eventType, error as Error, state?.reconnectAttempts || 0, subscriptionKey);
      
      // Attempt reconnection
      this.scheduleReconnection(subscriptionKey);
    }
  }

  /**
   * Increment local subscriber count
   * Cancels any pending cleanup for this event type
   */
  public addLocalSubscriber(eventType: EventType, subscriptionKey: string = eventType): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      console.warn(
        `[SubscriptionManager] Cannot add subscriber for ${eventType}: subscription not initialized`
      );
      return;
    }

    // Cancel any pending cleanup
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }

    // Increment subscriber count
    state.localSubscriberCount++;

    // Log in development mode
    if (process.env.NODE_ENV === 'development') {
      console.log(
        `[SubscriptionManager] Added local subscriber for ${eventType} (count: ${state.localSubscriberCount})`
      );
    }

    // Log lifecycle event in verbose mode
    logSubscriptionEvent(
      `Local subscriber added to backend subscription for ${eventType}`,
      { subscriberCount: state.localSubscriberCount }
    );
  }

  /**
   * Decrement local subscriber count and schedule cleanup if needed
   * Uses debounced cleanup to prevent rapid connect/disconnect cycles
   */
  public removeLocalSubscriber(eventType: EventType, subscriptionKey: string = eventType): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      console.warn(
        `[SubscriptionManager] Cannot remove subscriber for ${eventType}: subscription not found`
      );
      return;
    }

    // Decrement subscriber count
    state.localSubscriberCount = Math.max(0, state.localSubscriberCount - 1);

    // Log in development mode
    if (process.env.NODE_ENV === 'development') {
      console.log(
        `[SubscriptionManager] Removed local subscriber for ${eventType} (count: ${state.localSubscriberCount})`
      );
    }

    // Log lifecycle event in verbose mode
    logSubscriptionEvent(
      `Local subscriber removed from backend subscription for ${eventType}`,
      { subscriberCount: state.localSubscriberCount }
    );

    // Schedule cleanup if no subscribers remain
    if (state.localSubscriberCount === 0) {
      this.scheduleCleanup(subscriptionKey);
    }
  }

  /**
   * Schedule debounced cleanup for a subscription
   * Waits 1 second before actually closing the connection
   */
  private scheduleCleanup(subscriptionKey: string): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      return;
    }

    const eventType = state.eventType;

    // Clear any existing cleanup timer
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
    }

    // Schedule new cleanup
    state.cleanupTimer = setTimeout(() => {
      // Double-check subscriber count before cleanup
      if (state.localSubscriberCount === 0) {
        this.performCleanup(subscriptionKey);
      }
    }, this.CLEANUP_DEBOUNCE_MS);

    // Log in development mode
    if (process.env.NODE_ENV === 'development') {
      console.log(
        `[SubscriptionManager] Scheduled cleanup for ${eventType} in ${this.CLEANUP_DEBOUNCE_MS}ms`
      );
    }

    // Log lifecycle event in verbose mode
    logSubscriptionEvent(
      `Cleanup scheduled for ${eventType}`,
      { delayMs: this.CLEANUP_DEBOUNCE_MS }
    );
  }

  /**
   * Perform actual cleanup of a subscription
   * Closes the WebSocket connection and removes state
   */
  private performCleanup(subscriptionKey: string): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      return;
    }

    const eventType = state.eventType;

    // Clear cleanup timer
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }

    // Clear reconnect timer
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    // Unsubscribe from backend
    if (state.backendUnsubscribe) {
      try {
        state.backendUnsubscribe();
      } catch (error) {
        subscriptionLogger.error(
          `Error during backend unsubscribe for ${eventType}`,
          error as Error,
          { eventType }
        );
      }
      state.backendUnsubscribe = null;
    }

    // Track connection closed in metrics
    subscriptionLogger.trackConnectionClosed(eventType);

    // Mark as inactive
    state.isActive = false;

    // Remove from map
    this.subscriptions.delete(subscriptionKey);

    // Log in development mode
    if (process.env.NODE_ENV === 'development') {
      console.log(
        `[SubscriptionManager] Cleaned up backend subscription for ${eventType}`
      );
    }

    // Log lifecycle event in verbose mode
    logSubscriptionEvent(`Backend subscription cleaned up for ${eventType}`);
  }

  /**
   * Get active backend subscriptions
   * Returns information about all currently active subscriptions
   */
  public getActiveSubscriptions(): BackendSubscription[] {
    const activeSubscriptions: BackendSubscription[] = [];

    this.subscriptions.forEach((state) => {
      if (state.isActive && state.backendUnsubscribe) {
        activeSubscriptions.push({
          eventType: state.eventType,
          unsubscribe: state.backendUnsubscribe,
          subscriberCount: state.localSubscriberCount,
        });
      }
    });

    return activeSubscriptions;
  }

  /**
   * Force cleanup of a subscription
   * Immediately closes the connection without debounce
   */
  public cleanupSubscription(eventType: EventType, subscriptionKey: string = eventType): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      return;
    }

    // Clear any pending cleanup timer
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }

    // Clear any pending reconnect timer
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    // Perform immediate cleanup
    this.performCleanup(subscriptionKey);
  }

  /**
   * Emit a subscription error event to local subscribers
   * Includes event type, error details, timestamp, and attempt count
   */
  private emitSubscriptionError(eventType: EventType, error: Error, attemptCount: number, subscriptionKey: string = eventType): void {
    const state = this.subscriptions.get(subscriptionKey);
    const subscriberCount = state?.localSubscriberCount || 0;
    
    // Log error with production-safe logging (Requirement 7.5)
    subscriptionLogger.error(
      `Error in subscription for ${eventType}`,
      error,
      { 
        eventType,
        subscriberCount,
        attemptCount,
      }
    );

    // Create error event
    const errorEvent: SubscriptionError = {
      eventType,
      error,
      timestamp: new Date().toISOString(),
      attemptCount,
    };

    // Emit error event to local subscribers (Requirement 3.3)
    eventBus.emit(EVENT_TYPES.SUBSCRIPTION_ERROR, errorEvent);
  }

  /**
   * True when a stream error is an authorization refusal (expired or revoked
   * session, wrong organisation, or the subscription authorizer's own
   * refusal). Retrying cannot fix these; matching too much only stops the
   * retries, which is the safe direction.
   */
  private isAuthorizationError(error: unknown): boolean {
    const pattern =
      /unauthori[sz]ed|not authori[sz]ed|access denied|forbidden|CrossOrgSubscriptionError|permission denied/i;
    const e = error as
      | { name?: unknown; message?: unknown; errors?: unknown }
      | null
      | undefined;
    const texts: string[] = [];
    if (typeof error === 'string') texts.push(error);
    if (typeof e?.name === 'string') texts.push(e.name);
    if (typeof e?.message === 'string') texts.push(e.message);
    if (Array.isArray(e?.errors)) {
      for (const item of e.errors as Array<{ errorType?: unknown; message?: unknown }>) {
        if (typeof item?.errorType === 'string') texts.push(item.errorType);
        if (typeof item?.message === 'string') texts.push(item.message);
      }
    }
    return texts.some((t) => pattern.test(t));
  }

  /**
   * An established stream failed. An authorization refusal stops the
   * subscription for good (no retry loop against a denial); anything else
   * goes through the bounded backoff.
   */
  private handleStreamError(subscriptionKey: string, error: unknown): void {
    const state = this.subscriptions.get(subscriptionKey);
    if (!state || !state.isActive) {
      return;
    }

    if (this.isAuthorizationError(error)) {
      this.stopAfterAuthorizationFailure(subscriptionKey, error);
      return;
    }

    this.reconnectAfterStreamEnd(subscriptionKey);
  }

  /**
   * The server ended the stream without an error: the backend invalidates a
   * user's streams when their membership changes. Resubscribing runs the
   * subscription authorizer again, which refuses a user who no longer
   * belongs.
   */
  private handleStreamComplete(subscriptionKey: string): void {
    const state = this.subscriptions.get(subscriptionKey);
    if (!state || !state.isActive) {
      return;
    }
    this.reconnectAfterStreamEnd(subscriptionKey);
  }

  private reconnectAfterStreamEnd(subscriptionKey: string): void {
    const state = this.subscriptions.get(subscriptionKey);
    if (!state) {
      return;
    }
    if (Date.now() - state.connectedAt >= this.STABLE_CONNECTION_MS) {
      state.reconnectAttempts = 0;
    }
    this.scheduleReconnection(subscriptionKey);
  }

  private stopAfterAuthorizationFailure(subscriptionKey: string, error: unknown): void {
    const state = this.subscriptions.get(subscriptionKey);
    if (!state) {
      return;
    }

    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.backendUnsubscribe) {
      try {
        state.backendUnsubscribe();
      } catch (unsubscribeError) {
        console.error(
          `[SubscriptionManager] Error cleaning up refused subscription for ${state.eventType}:`,
          unsubscribeError
        );
      }
      state.backendUnsubscribe = null;
    }
    // Inactive but kept, like the max-attempts stop, so an explicit
    // re-initialisation (a fresh user action) can try again.
    state.isActive = false;

    const reason = new Error(
      `Subscription refused: not authorized (${
        error instanceof Error ? error.message : 'authorization error'
      })`
    );
    subscriptionLogger.trackReconnectionFailure(state.eventType, reason);
    this.emitSubscriptionError(state.eventType, reason, state.reconnectAttempts, subscriptionKey);
  }

  /**
   * Schedule reconnection with exponential backoff
   * Implements exponential backoff: 1s, 2s, 4s, 8s, max 30s
   * Stops after MAX_RECONNECT_ATTEMPTS (5) failed attempts
   */
  private scheduleReconnection(subscriptionKey: string): void {
    const state = this.subscriptions.get(subscriptionKey);
    
    if (!state) {
      return;
    }

    const eventType = state.eventType;

    // Check if we've exceeded max reconnect attempts
    if (state.reconnectAttempts >= state.maxReconnectAttempts) {
      const error = new Error(`Max reconnection attempts (${state.maxReconnectAttempts}) reached`);
      
      // Track reconnection failure
      subscriptionLogger.trackReconnectionFailure(eventType, error);
      
      // Emit final error event
      this.emitSubscriptionError(
        eventType,
        error,
        state.reconnectAttempts,
        subscriptionKey
      );
      
      // Mark as inactive but keep state for potential manual reconnection
      state.isActive = false;
      return;
    }

    // Clear any existing reconnect timer
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    // Calculate exponential backoff delay: 2^attempt * initial delay, capped at max
    const delay = Math.min(
      Math.pow(2, state.reconnectAttempts) * this.INITIAL_RECONNECT_DELAY_MS,
      this.MAX_RECONNECT_DELAY_MS
    );

    // Increment attempt count
    state.reconnectAttempts++;

    // Track reconnection attempt
    subscriptionLogger.trackReconnectionAttempt(eventType, state.reconnectAttempts);

    // Log reconnection attempt
    if (process.env.NODE_ENV === 'development') {
      console.log(
        `[SubscriptionManager] Scheduling reconnection for ${eventType} in ${delay}ms (attempt ${state.reconnectAttempts}/${state.maxReconnectAttempts})`
      );
    }

    // Log lifecycle event in verbose mode
    logSubscriptionEvent(
      `Reconnection scheduled for ${eventType}`,
      { 
        delayMs: delay,
        attempt: state.reconnectAttempts,
        maxAttempts: state.maxReconnectAttempts
      }
    );

    // Schedule reconnection
    state.reconnectTimer = setTimeout(() => {
      if (process.env.NODE_ENV === 'development') {
        console.log(
          `[SubscriptionManager] Attempting reconnection for ${eventType} (attempt ${state.reconnectAttempts}/${state.maxReconnectAttempts})`
        );
      }

      // Log lifecycle event in verbose mode
      logSubscriptionEvent(
        `Reconnection attempt for ${eventType}`,
        { 
          attempt: state.reconnectAttempts,
          maxAttempts: state.maxReconnectAttempts
        }
      );

      // Clean up old subscription if it exists
      if (state.backendUnsubscribe) {
        try {
          state.backendUnsubscribe();
        } catch (error) {
          console.error(
            `[SubscriptionManager] Error cleaning up old subscription for ${eventType}:`,
            error
          );
        }
        state.backendUnsubscribe = null;
      }

      // Attempt to recreate the subscription
      this.createBackendSubscription(
        state.eventType,
        state.subscriptionQuery,
        state.variables,
        state.transformer,
        state.subscriptionKey
      );
    }, delay);
  }

  /**
   * Clear all subscriptions (for testing)
   */
  public clearAll(): void {
    this.subscriptions.forEach((state, subscriptionKey) => {
      this.cleanupSubscription(state.eventType, subscriptionKey);
    });
    this.subscriptions.clear();
  }
}

// Export singleton instance
export const subscriptionManager = SubscriptionManager.getInstance();

// Export class for testing
export { SubscriptionManager };
