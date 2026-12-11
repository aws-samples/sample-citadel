/**
 * annotateFromCarried on the Lambda facade segment (CIT-693).
 *
 * In Lambda, `AWSXRay.getSegment()` returns the facade segment the SDK builds
 * (aws-xray-sdk-core dist/lib/env/aws_lambda.js): its addAnnotation and
 * addMetadata are warning no-ops, so annotations written to it are lost. Only
 * a subsegment of the facade is recorded. These tests pin that every carried
 * annotation goes to a named subsegment that is closed on every path, that
 * nothing is attempted on the facade, and that a non-facade segment is
 * annotated directly as before.
 */
import type * as TraceContextModule from "../trace-context";

const FULL_CARRIED = {
  correlationId: "corr-1",
  traceId: "1-5e1b4151-5ac6c58f5b5349a5d9d9e4e7",
  executionId: "exec-1",
  nodeId: "node-1",
  sessionId: "sess-1",
  runId: "run-1",
};

const EXPECTED_ANNOTATIONS: Array<[string, string]> = [
  ["correlation_id", "corr-1"],
  ["source_trace_id", "1-5e1b4151-5ac6c58f5b5349a5d9d9e4e7"],
  ["execution_id", "exec-1"],
  ["node_id", "node-1"],
  ["session_id", "sess-1"],
  ["run_id", "run-1"],
];

function makeSubsegment() {
  return {
    addAnnotation: jest.fn(),
    addMetadata: jest.fn(),
    close: jest.fn(),
  };
}

function makeFacade(sub: ReturnType<typeof makeSubsegment> | undefined) {
  return {
    name: "facade",
    addAnnotation: jest.fn(),
    addMetadata: jest.fn(),
    addNewSubsegment: jest.fn().mockReturnValue(sub),
  };
}

async function loadWithSegment(
  segment: unknown,
): Promise<typeof TraceContextModule> {
  jest.resetModules();
  jest.doMock("aws-xray-sdk-core", () => ({
    getSegment: jest.fn().mockReturnValue(segment),
    setContextMissingStrategy: jest.fn(),
    captureAWSv3Client: jest.fn((c: unknown) => c),
  }));
  return (await import("../trace-context")) as typeof TraceContextModule;
}

afterEach(() => {
  jest.dontMock("aws-xray-sdk-core");
  jest.resetModules();
});

describe("annotateFromCarried — Lambda facade segment", () => {
  it("writes every annotation and the trace_context metadata to a named subsegment", async () => {
    const sub = makeSubsegment();
    const facade = makeFacade(sub);
    const { annotateFromCarried } = await loadWithSegment(facade);

    annotateFromCarried(FULL_CARRIED);

    expect(facade.addNewSubsegment).toHaveBeenCalledTimes(1);
    const name = facade.addNewSubsegment.mock.calls[0][0];
    expect(typeof name).toBe("string");
    expect(name.length).toBeGreaterThan(0);
    for (const [key, value] of EXPECTED_ANNOTATIONS) {
      expect(sub.addAnnotation).toHaveBeenCalledWith(key, value);
    }
    expect(sub.addAnnotation).toHaveBeenCalledTimes(
      EXPECTED_ANNOTATIONS.length,
    );
    expect(sub.addMetadata).toHaveBeenCalledWith("trace_context", FULL_CARRIED);
  });

  it("attempts no annotation and no metadata on the facade itself", async () => {
    const facade = makeFacade(makeSubsegment());
    const { annotateFromCarried } = await loadWithSegment(facade);

    annotateFromCarried(FULL_CARRIED);

    expect(facade.addAnnotation).not.toHaveBeenCalled();
    expect(facade.addMetadata).not.toHaveBeenCalled();
  });

  it("closes the subsegment exactly once after annotating", async () => {
    const sub = makeSubsegment();
    const order: string[] = [];
    sub.addAnnotation.mockImplementation(() => order.push("annotate"));
    sub.addMetadata.mockImplementation(() => order.push("metadata"));
    sub.close.mockImplementation(() => order.push("close"));
    const { annotateFromCarried } = await loadWithSegment(makeFacade(sub));

    annotateFromCarried(FULL_CARRIED);

    expect(sub.close).toHaveBeenCalledTimes(1);
    expect(order[order.length - 1]).toBe("close");
  });

  it("closes the subsegment and does not throw when an annotation throws", async () => {
    const sub = makeSubsegment();
    sub.addAnnotation.mockImplementation(() => {
      throw new Error("annotation failed");
    });
    const { annotateFromCarried } = await loadWithSegment(makeFacade(sub));

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
    expect(sub.close).toHaveBeenCalledTimes(1);
  });

  it("does not throw when closing the subsegment throws", async () => {
    const sub = makeSubsegment();
    sub.close.mockImplementation(() => {
      throw new Error("close failed");
    });
    const { annotateFromCarried } = await loadWithSegment(makeFacade(sub));

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
  });

  it("does not throw and does not touch the facade when the subsegment cannot be opened", async () => {
    const facade = makeFacade(undefined);
    facade.addNewSubsegment.mockImplementation(() => {
      throw new Error("cannot open");
    });
    const { annotateFromCarried } = await loadWithSegment(facade);

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
    expect(facade.addAnnotation).not.toHaveBeenCalled();
    expect(facade.addMetadata).not.toHaveBeenCalled();
  });

  it("does not throw when addNewSubsegment returns nothing", async () => {
    const facade = makeFacade(undefined);
    const { annotateFromCarried } = await loadWithSegment(facade);

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
    expect(facade.addAnnotation).not.toHaveBeenCalled();
  });

  it("opens no subsegment when carried is undefined", async () => {
    const facade = makeFacade(makeSubsegment());
    const { annotateFromCarried } = await loadWithSegment(facade);

    annotateFromCarried(undefined);

    expect(facade.addNewSubsegment).not.toHaveBeenCalled();
  });

  it("annotates only the fields present", async () => {
    const sub = makeSubsegment();
    const { annotateFromCarried } = await loadWithSegment(makeFacade(sub));

    annotateFromCarried({ runId: "run-9" });

    expect(sub.addAnnotation).toHaveBeenCalledTimes(1);
    expect(sub.addAnnotation).toHaveBeenCalledWith("run_id", "run-9");
    expect(sub.close).toHaveBeenCalledTimes(1);
  });
});

describe("annotateFromCarried — non-facade segment (unchanged behaviour)", () => {
  it("annotates a regular segment directly and opens no subsegment", async () => {
    const segment = {
      name: "my-handler",
      addAnnotation: jest.fn(),
      addMetadata: jest.fn(),
      addNewSubsegment: jest.fn(),
    };
    const { annotateFromCarried } = await loadWithSegment(segment);

    annotateFromCarried(FULL_CARRIED);

    for (const [key, value] of EXPECTED_ANNOTATIONS) {
      expect(segment.addAnnotation).toHaveBeenCalledWith(key, value);
    }
    expect(segment.addMetadata).toHaveBeenCalledWith(
      "trace_context",
      FULL_CARRIED,
    );
    expect(segment.addNewSubsegment).not.toHaveBeenCalled();
  });

  it("does not throw when there is no segment", async () => {
    const { annotateFromCarried } = await loadWithSegment(undefined);

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
  });

  it("does not throw when getSegment throws", async () => {
    jest.resetModules();
    jest.doMock("aws-xray-sdk-core", () => ({
      getSegment: jest.fn(() => {
        throw new Error("no context");
      }),
      setContextMissingStrategy: jest.fn(),
      captureAWSv3Client: jest.fn((c: unknown) => c),
    }));
    const { annotateFromCarried } =
      (await import("../trace-context")) as typeof TraceContextModule;

    expect(() => annotateFromCarried(FULL_CARRIED)).not.toThrow();
  });
});

describe("annotateFromCarried — real aws-xray-sdk-core facade", () => {
  const ENV_KEYS = [
    "LAMBDA_TASK_ROOT",
    "AWS_LAMBDA_FUNCTION_NAME",
    "_X_AMZN_TRACE_ID",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
    }
    process.env.LAMBDA_TASK_ROOT = "/var/task";
    process.env.AWS_LAMBDA_FUNCTION_NAME = "citadel-test";
    process.env._X_AMZN_TRACE_ID =
      "Root=1-5e1b4151-5ac6c58f5b5349a5d9d9e4e7;Parent=53995c3f42cd8ad8;Sampled=1";
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it("records every annotation on a closed subsegment of the SDK's facade and none on the facade", async () => {
    jest.resetModules();
    jest.dontMock("aws-xray-sdk-core");
    const sdk =
      (await import("aws-xray-sdk-core")) as typeof import("aws-xray-sdk-core");
    const { annotateFromCarried } =
      (await import("../trace-context")) as typeof TraceContextModule;

    const facade = sdk.getSegment() as unknown as {
      name: string;
      addAnnotation: (...a: unknown[]) => void;
      addMetadata: (...a: unknown[]) => void;
      addNewSubsegment: (name: string) => {
        annotations?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
        isClosed: () => boolean;
      };
    };
    expect(facade.name).toBe("facade");
    const facadeAnnotate = jest.spyOn(facade, "addAnnotation");
    const facadeMetadata = jest.spyOn(facade, "addMetadata");
    const opened: Array<ReturnType<typeof facade.addNewSubsegment>> = [];
    const realOpen = facade.addNewSubsegment.bind(facade);
    jest.spyOn(facade, "addNewSubsegment").mockImplementation((name) => {
      const sub = realOpen(name);
      opened.push(sub);
      return sub;
    });

    annotateFromCarried(FULL_CARRIED);

    expect(facadeAnnotate).not.toHaveBeenCalled();
    expect(facadeMetadata).not.toHaveBeenCalled();
    expect(opened).toHaveLength(1);
    expect(opened[0].annotations).toEqual({
      correlation_id: "corr-1",
      source_trace_id: "1-5e1b4151-5ac6c58f5b5349a5d9d9e4e7",
      execution_id: "exec-1",
      node_id: "node-1",
      session_id: "sess-1",
      run_id: "run-1",
    });
    expect(opened[0].isClosed()).toBe(true);
  });
});
