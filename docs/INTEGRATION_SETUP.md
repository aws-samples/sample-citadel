# Integration Types Documentation

This document provides setup instructions and troubleshooting guidance for all supported integration types in the Citadel platform.

## Table of Contents

- [Supported Types](#supported-types)
- [SaaS Integrations](#saas-integrations)
  - [Confluence](#confluence)
  - [Jira](#jira)
  - [ServiceNow](#servicenow)
  - [Slack](#slack)
  - [Microsoft](#microsoft)
  - [Zendesk](#zendesk)
  - [PagerDuty](#pagerduty)
- [AgentCore Integrations](#agentcore-integrations)
  - [AWS Lambda](#aws-lambda)
  - [AWS Services (Smithy)](#aws-services-smithy)
  - [MCP Server](#mcp-server)
- [Troubleshooting](#troubleshooting)

---

## Supported Types

Ten integration types are supported. Each has a connector spec in `BACKEND_CONNECTOR_REGISTRY` (`backend/src/utils/connector-registry.ts`) and a connection test (`backend/src/utils/connection-tester.ts`); the sections below cover each one.

| Category | Types | Authentication |
|----------|-------|----------------|
| SaaS (7) | Confluence, Jira, ServiceNow, Slack, Microsoft, Zendesk, PagerDuty | API key (Confluence, Jira, Zendesk), basic auth (ServiceNow), OAuth 2.0 (Slack, Microsoft), bearer token (PagerDuty) |
| AgentCore (3) | AWS Lambda, AWS Services (Smithy), MCP Server | IAM role (Lambda, Smithy), configurable (MCP Server) |

**Not supported:** SharePoint, Salesforce and GitHub. They were once listed in the GraphQL `IntegrationType` enum without a connector spec, and `createIntegration` rejected them with `Unknown connector type`. They are no longer in the enum, so AppSync rejects them at the API layer. To reach SharePoint files and sites, use the [Microsoft](#microsoft) connector (Graph API). `backend/src/utils/__tests__/connector-registry.test.ts` fails when the enum and `BACKEND_CONNECTOR_REGISTRY` list different types, and `scripts/verify-doc-claims.js` fails when this document, the README or another doc states a count that differs from the registry.

### Pre-deploy check: rows with a removed type

A row stored with one of the removed types can no longer be returned by the API, because its `integrationType` is no longer a valid enum value. Before you deploy the change that removed them, scan the integrations table:

```bash
cd backend
npm run integrations:scan-types -- --env <env> --region <region>
# or name the table yourself
npm run integrations:scan-types -- --table <table-name> --region <region>
```

The scan is read-only (it has no `--apply`). It prints one `[FINDING] integrationId=... type=... organisation=...` line for every row whose type is not a connector-registry key, then a count by type, and exits 1 when any exist. It prints no credentials, configuration or secret ARN. Needs `dynamodb:Scan` on the table and `cloudformation:DescribeStacks` on `citadel-backend-<env>` (not needed with `--table`). Without `--table` it takes the table from the stack output whose key contains `IntegrationsTable`, and falls back to `citadel-integrations-<env>` when the stack has none.

Exit 0 means the deploy is safe for integrations. On exit 1, decide per row (delete it, or recreate it as a supported type) before deploying. See [backend/scripts/README.md](../backend/scripts/README.md#scan-integration-types).

---

## SaaS Integrations

### Confluence

Connect to Atlassian Confluence for documentation and knowledge base management.

**Authentication Method:** API Key

**Setup Instructions:**
1. Log in to your Atlassian account
2. Go to Account Settings > Security > API tokens
3. Create a new API token
4. In the integration form, provide:
   - Email: Your Atlassian account email
   - API Token: The token you just created
   - Base URL: Your Confluence instance URL (e.g., https://your-domain.atlassian.net)

**Required Permissions:**
- Read access to Confluence spaces
- Write access if you want to create/update pages

---

### Jira

Connect to Atlassian Jira for issue tracking and project management.

**Authentication Method:** API Key

**Setup Instructions:**
1. Log in to your Atlassian account
2. Go to Account Settings > Security > API tokens
3. Create a new API token
4. In the integration form, provide:
   - Email: Your Atlassian account email
   - API Token: The token you just created
   - Base URL: Your Jira instance URL (e.g., https://your-domain.atlassian.net)

**Required Permissions:**
- Read access to Jira projects
- Write access if you want to create/update issues

---

### ServiceNow

Connect to ServiceNow for IT service management and workflow automation.

**Authentication Method:** Basic Auth

**Setup Instructions:**
1. Log in to your ServiceNow instance as an administrator
2. Create a dedicated integration user account
3. In the integration form, provide:
   - Username: ServiceNow username
   - Password: ServiceNow password
   - Instance URL: Your ServiceNow instance URL (e.g., https://your-instance.service-now.com)

**Required Permissions:**
- Read access to tables you want to query
- Write access if you want to create/update records

---

### Slack

Connect to Slack for team communication and notifications.

**Authentication Method:** OAuth 2.0

**Setup Instructions:**
1. Go to https://api.slack.com/apps
2. Create a new Slack app or select an existing one
3. Go to OAuth & Permissions
4. Add the required scopes (e.g., chat:write, channels:read)
5. Install the app to your workspace
6. In the integration form, provide:
   - Client ID: From Basic Information
   - Client Secret: From Basic Information
   - Workspace ID: Your Slack workspace ID

**Required Scopes:**
- `chat:write` - Send messages
- `channels:read` - List channels
- `users:read` - Read user information

---

### Microsoft

Connect to Microsoft SharePoint and Teams via Graph API.

**Authentication Method:** OAuth 2.0

**Setup Instructions:**
1. Go to Azure Portal > Azure Active Directory > App registrations
2. Create a new app registration
3. Go to Certificates & secrets and create a new client secret
4. Go to API permissions and add required Microsoft Graph permissions
5. In the integration form, provide:
   - Client ID: Application (client) ID from app registration
   - Client Secret: The secret you created
   - Tenant ID: Directory (tenant) ID from Azure AD

**Required Permissions:**
- `Files.Read.All` - Read files in SharePoint
- `Sites.Read.All` - Read SharePoint sites
- `User.Read` - Read user profile

---

### Zendesk

Connect to Zendesk for customer support and ticketing.

**Authentication Method:** API Key

**Setup Instructions:**
1. Log in to your Zendesk account as an administrator
2. Go to Admin > Channels > API
3. Enable token access and create a new API token
4. In the integration form, provide:
   - Email: Your Zendesk account email
   - API Token: The token you created
   - Subdomain: Your Zendesk subdomain (from your-company.zendesk.com)

**Required Permissions:**
- Read access to tickets
- Write access if you want to create/update tickets

---

### PagerDuty

Connect to PagerDuty for incident management and on-call scheduling.

**Authentication Method:** Bearer Token

**Setup Instructions:**
1. Log in to your PagerDuty account
2. Go to Integrations > API Access Keys
3. Create a new API key
4. In the integration form, provide:
   - API Token: The API key you created

**Required Permissions:**
- Read access to incidents
- Write access if you want to create/update incidents

---

## AgentCore Integrations

### AWS Lambda

Execute custom business logic via Lambda functions as MCP tools.

**Authentication Method:** IAM Role

**Setup Instructions:**

1. **Create an IAM Execution Role:**
   ```bash
   # Create a trust policy for Lambda
   cat > trust-policy.json << EOF
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": {
           "Service": "lambda.amazonaws.com"
         },
         "Action": "sts:AssumeRole"
       }
     ]
   }
   EOF
   
   # Create the role
   aws iam create-role \
     --role-name LambdaExecutionRole \
     --assume-role-policy-document file://trust-policy.json
   
   # Attach the Lambda execution policy
   aws iam attach-role-policy \
     --role-name LambdaExecutionRole \
     --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
   ```

2. **Create Your Lambda Function:**
   ```python
   # example_function.py
   def lambda_handler(event, context):
       # Your business logic here
       return {
           'statusCode': 200,
           'body': 'Hello from Lambda!'
       }
   ```

3. **Define the Tool Schema:**
   ```json
   {
     "name": "my_custom_tool",
     "description": "Executes custom business logic",
     "inputSchema": {
       "type": "object",
       "properties": {
         "input_param": {
           "type": "string",
           "description": "Input parameter for the function"
         }
       },
       "required": ["input_param"]
     }
   }
   ```

4. **Configure the Integration:**
   - Execution Role ARN: `arn:aws:iam::123456789012:role/LambdaExecutionRole`
   - Lambda Function ARN: `arn:aws:lambda:us-east-1:123456789012:function:MyFunction`
   - Tool Schema: Paste the JSON schema from step 3
   - AWS Region: The region where your Lambda function is deployed (e.g., `us-east-1`)

**Required IAM Permissions:**
- `lambda:InvokeFunction` - To invoke the Lambda function

**Capability brokers (a broker integration):** when the Lambda Function ARN names a platform capability broker (a function called `citadel-cap-<name>-<environment>` in the platform account, region and environment), the integration is a broker integration. Brokers are called through their own function URL with a signed request, never through the AgentCore gateway, so a broker integration skips the gateway path. An agent calls a broker once it declares the integration in its `requiredPermissions.integrations`, which the console sets through the Integrations checkboxes of the agent's Details tab or the Create Worker wizard (CIT-826, CIT-831; see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#calling-a-broker-from-agent-code-cit-784-cit-826)):

- It needs only `config.lambdaArn` and the broker's own keys (below). It takes no execution role, no tool schema and no region. The `credentials` argument is required by the GraphQL schema, so send `{}`; anything sent in it is not stored.
- Citadel creates no secret, no SSM parameters and no gateway target, and emits no `integration.connect.requested` event. The row starts `CONFIGURED`, which a broker already accepts.
- Citadel creates the role `citadel-int-<integrationId>`, which may call that one broker's function URL (`lambda:InvokeFunctionUrl`) and nothing else. Deleting the integration deletes the role. Any other Lambda ARN gets no role and takes the gateway path above.
- **Test Connection** reads the broker's function URL configuration (`lambda:GetFunctionUrlConfig`) and passes when the broker exists and its URL requires `AWS_IAM` signing. It moves the integration to `TESTED`. It does not call the broker, so it proves that the broker is deployed and locked, not that a call works. There is no Connect step: `connectIntegration` is refused for a broker integration, and a `CONFIGURED` or `TESTED` one is already usable.
- An update may change the broker's keys or point the integration at another broker. Pointing it at a function that is not a broker is refused: create a new integration instead. An update checks the configuration as a create does: the `config` must be a JSON object, and the stored keys merged with it must still hold the broker's `lambdaArn`; otherwise it fails with `Invalid configuration` before any write. Keys are merged: an update never removes a stored key. An update also takes `name` and `description` (see [Name and description](#name-and-description-of-an-integration-cit-846)).
- An integration that names a broker only by a wrong account, region or environment is not a broker integration, so it fails validation as a gateway integration would.

In the console the Lambda form switches to broker mode as soon as the ARN looks like `citadel-cap-<name>-<environment>`: it hides the execution role, tool schema and region, and shows one JSON field for the broker's keys. The form shows no Authentication heading in this mode. A refused create is shown as an alert inside the open dialog. After Test Connection the banner says the broker needs no Connect step, and the card of a broker integration never offers a Connect button.

### Name and description of an integration (CIT-846)

Every integration has a `name` and an optional `description`, set on `createIntegration` and changed with `updateIntegration`. A description is text of at most 500 characters. The server trims it, and refuses a longer value or a value that is not text before any write. On `updateIntegration`, an empty string removes the stored description and an omitted `description` keeps it.

In the console, the card of an integration shows:

- its own name as the title, and the connector's name (for example `AWS Lambda`) as a secondary label next to the provider;
- its own description. When it has none, a capability broker integration shows one sentence on what a broker does, and any other integration shows the connector's generic description;
- **Edit** on a card that offers Test Connection or Connect, so a tested capability broker integration can be changed. A card in `CREATED` or `CONNECTED` state offers **Configure** for the same form.

The edit form opens with the integration's own name, description and settings, and sends `name` or `description` only when it changed. A capability broker's edit goes through the same checks as any update: the caller holds `registry:update` (architects and admins), and the integration belongs to the caller's organisation (a platform admin is confined to its own organisation, as the role-gate mode sets). A broker edit sends no credentials, and the backend ignores any it receives.

```graphql
mutation {
  createIntegration(input: {
    integrationType: AWS_LAMBDA
    name: "Docs reader"
    orgId: "<your organisation id>"
    credentials: "{}"
    config: "{\"lambdaArn\": \"arn:aws:lambda:<region>:<account>:function:citadel-cap-docparse-<environment>\"}"
  }) { integrationId status }
}
```

Who may do this: a signed-in architect of the organisation (the `registry:create` and `registry:update` permissions), or a platform admin for their own organisation. The `org-admin` role alone does not hold them. See [POLICY_MANAGER.md](POLICY_MANAGER.md#integration-roles-for-capability-brokers-cit-782).

**Caps of a broker integration and what one agent can use:** each broker has fixed per-integration caps, set in its code and not changeable from an integration row, a parameter or a page. An agent's calls are also held to half of them, so an integration with one agent gives that agent at most the figures in the last two columns, and the other half stays free for other agents of the integration. This keeps one agent from using up a day cap that other agents share.

| Broker | Integration cap (a minute, a day) | One agent: half (a minute, a day) | Also |
| --- | --- | --- | --- |
| `cap-docparse` | 20, 1000 | 10, 500 | Textract: 200 pages a day per integration, not divided by agent |
| `cap-http` | 60, 5000 | 30, 2500 | |
| `cap-mail` | 10, 200 | 5, 100 | 5 recipients a message: at most 500 recipients a day for one agent |
| `cap-mcp` | 30, 2000 | 15, 1000 | up to 4 requests to the server a call: at most 4000 a day for one agent |

- The share is half of each cap, rounded down, and at least 1. A call over the share is answered 429 `rate_limited` (minute) or `daily_cap` (day) and its ledger row has the reason `agent_rate_limited` or `agent_daily_cap`; the integration's own counters are not touched by that call.
- An agent has one counter per capability, not per integration. An agent that declares several integrations of one broker stays under one half in total.
- A call signed by the integration's own role (`citadel-int-<integrationId>`) names no agent and gets the whole integration cap.
- The integration cap still bounds all the agents of an integration together. Nothing bounds the sum over the integrations of an organisation: each integration has its own counters.
- Where it is stated per broker: [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#capability-brokers) (framework step 3), [CAP_MAIL.md](CAP_MAIL.md), [DOCUMENT_BROKER.md](DOCUMENT_BROKER.md).

**Mail broker:** an integration whose Lambda Function ARN names `citadel-cap-mail-<environment>` carries `config.allowedRecipientDomains`, the exact domains its agents may send mail to. Without it no recipient is allowed. See [CAP_MAIL.md](CAP_MAIL.md).

**HTTP broker:** an integration whose Lambda Function ARN names `citadel-cap-http-<environment>` also carries `config.endpoints`, the list of HTTPS APIs its agents may call: a base URL, the allowed methods and, optionally, the Secrets Manager secret that holds the credential. The secret must be named `/citadel/integrations/<orgId>/cap-http/<name>` and hold `{"value": "<header value>"}`. The agent names an endpoint and a path, never a URL, and the broker refuses private, metadata and redirected targets. The format and every check are in [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#the-http-broker-cap-http-cit-785).

**MCP broker (IMAP and other customer-run MCP servers):** an integration whose Lambda Function ARN names `citadel-cap-mcp-<environment>` lets its agents call tools of an MCP server that the customer runs, for example an IMAP mail server. Citadel holds no mailbox credential: the customer's server logs in to the mailbox. Per environment, an operator:

1. creates an `AWS_LAMBDA` integration (not an `MCP Server` one) whose Lambda Function ARN is the broker's, and adds `config.endpoints`: for each server a name, its HTTPS MCP URL (`baseUrl`), the `tools` its agents may call (list the tools that read mail, not the ones that delete or move it), and optionally `secretArn` and `authHeader`;
2. creates the secret named `/citadel/integrations/<orgId>/cap-mcp/<name>` with `{"value": "<the whole Authorization header value>"}`, and puts its ARN in `secretArn`;
3. keeps the integration id and the secret name, to undo it: deleting the integration deletes its role, and the secret is deleted separately.

The agent names an endpoint and a tool, never a URL, and the broker refuses private, metadata and redirected targets and any tool that is not listed. Servers that need OAuth 2.0 are not supported. The format and every check are in [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#the-mcp-broker-cap-mcp-cit-788).

**Document broker:** an integration whose Lambda Function ARN names `citadel-cap-docparse-<environment>` needs no configuration keys. The broker reads a document of an S3 data store of the organisation, through the read-only twin role (`citadel-ds-ro-<id>`) of that store; stores connected before the twin roles existed need the backfill script first. See [DOCUMENT_BROKER.md](DOCUMENT_BROKER.md).

**Troubleshooting:**
- **Error: "Invalid Lambda ARN format"** - Ensure your Lambda ARN follows the format: `arn:aws:lambda:region:account:function:function-name`
- **Error: "Execution role lacks necessary permissions"** - Add `lambda:InvokeFunction` permission to the execution role
- **Error: "Tool schema must be valid JSON"** - Validate your JSON syntax using a JSON validator
- **Error: "Tool schema must include required fields"** - Ensure your schema includes `name`, `description`, and `inputSchema` fields

---

### AWS Services (Smithy)

Direct integration with AWS services like DynamoDB, S3, Lambda, SQS, and SNS.

**Authentication Method:** IAM Role

**Setup Instructions:**

1. **Create an IAM Execution Role:**
   ```bash
   # Create a trust policy for the service
   cat > trust-policy.json << EOF
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": {
           "Service": "bedrock.amazonaws.com"
         },
         "Action": "sts:AssumeRole"
       }
     ]
   }
   EOF
   
   # Create the role
   aws iam create-role \
     --role-name ServiceExecutionRole \
     --assume-role-policy-document file://trust-policy.json
   ```

2. **Attach Service-Specific Permissions:**

   **For DynamoDB:**
   ```bash
   aws iam attach-role-policy \
     --role-name ServiceExecutionRole \
     --policy-arn arn:aws:iam::aws:policy/AmazonDynamoDBReadOnlyAccess
   ```

   **For S3:**
   ```bash
   aws iam attach-role-policy \
     --role-name ServiceExecutionRole \
     --policy-arn arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess
   ```

   **For SQS:**
   ```bash
   aws iam attach-role-policy \
     --role-name ServiceExecutionRole \
     --policy-arn arn:aws:iam::aws:policy/AmazonSQSFullAccess
   ```

   **For SNS:**
   ```bash
   aws iam attach-role-policy \
     --role-name ServiceExecutionRole \
     --policy-arn arn:aws:iam::aws:policy/AmazonSNSFullAccess
   ```

3. **Configure the Integration:**
   - Execution Role ARN: `arn:aws:iam::123456789012:role/ServiceExecutionRole`
   - AWS Service: Select from dropdown (DynamoDB, S3, Lambda, SQS, SNS)
   - AWS Region: The region for the service (e.g., `us-east-1`)

**Required IAM Permissions:**
- **DynamoDB:** `dynamodb:ListTables`, `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:Query`, `dynamodb:Scan`
- **S3:** `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`
- **Lambda:** `lambda:InvokeFunction`, `lambda:ListFunctions`
- **SQS:** `sqs:SendMessage`, `sqs:ReceiveMessage`, `sqs:DeleteMessage`
- **SNS:** `sns:Publish`, `sns:Subscribe`, `sns:ListTopics`

**Troubleshooting:**
- **Error: "Invalid IAM Role ARN format"** - Ensure your role ARN follows the format: `arn:aws:iam::account:role/role-name`
- **Error: "Execution role lacks permissions for {service}"** - Add the appropriate service permissions to the execution role
- **Error: "Invalid AWS region code"** - Use a valid AWS region code like `us-east-1`, `eu-west-1`, etc.

---

### MCP Server

Connect to external MCP-compatible servers for specialized tools and third-party services.

**Not callable from an agent run:** an MCP Server integration feeds the shared AgentCore Gateway only. An agent's code cannot call it. To let agent code call a customer-run MCP server (for example an IMAP server), use the MCP broker described under [AWS Lambda](#aws-lambda).

**Authentication Method:** Configurable (API Key, OAuth 2.0, or Custom)

**Setup Instructions:**

#### API Key Authentication

1. **Obtain API Key from MCP Server Provider:**
   - Contact your MCP server provider or check their documentation
   - Generate an API key from their dashboard

2. **Configure the Integration:**
   - Authentication Method: Select "API Key"
   - MCP Server URL: `https://mcp.example.com`
   - API Key: Your API key from step 1

#### OAuth 2.0 Authentication

1. **Register Your Application:**
   - Go to your MCP server provider's developer portal
   - Create a new OAuth application
   - Note the Client ID and Client Secret

2. **Configure the Integration:**
   - Authentication Method: Select "OAuth 2.0"
   - MCP Server URL: `https://mcp.example.com`
   - Client ID: Your OAuth client ID
   - Client Secret: Your OAuth client secret

#### Custom Authentication

1. **Consult MCP Server Documentation:**
   - Check your MCP server's authentication requirements
   - Prepare any custom headers or tokens needed

2. **Configure the Integration:**
   - Authentication Method: Select "Custom"
   - MCP Server URL: `https://mcp.example.com`
   - Follow any additional configuration steps provided by your MCP server

**Required Permissions:**
- Varies by MCP server provider
- Typically requires read access to tools and resources

**Troubleshooting:**
- **Error: "MCP Server URL must be a valid HTTPS URL"** - Ensure your URL uses HTTPS protocol and is properly formatted
- **Error: "Unable to connect to MCP server"** - Check network connectivity and ensure the server URL is correct
- **Error: "MCP server authentication failed"** - Verify your API key or OAuth credentials are correct and not expired

---

## Troubleshooting

### General Issues

**Integration Status Stuck in "Configuring":**
- Ensure all required fields are filled in correctly
- Test the connection to verify credentials
- Check the error message for specific issues

**Connection Test Fails:**
- Verify credentials are correct
- Check network connectivity
- Ensure the service is accessible from your environment
- Review IAM permissions for AWS integrations

**Integration Disconnects Unexpectedly:**
- Check if credentials have expired
- Verify the service is still accessible
- Review error logs for specific issues

### AWS-Specific Issues

**AgentCore Gateway Not Configured:**
- Verify the Services Stack deployed successfully
- Check that the Gateway ID is exported from the Services Stack
- Redeploy the backend stack to ensure Gateway ID is imported:
  ```bash
  ./deploy.sh --backend-only --profile your-profile
  ```

**IAM Role Permissions:**
- Use the AWS IAM Policy Simulator to test permissions
- Ensure the trust policy allows the correct service to assume the role
- Check CloudWatch Logs for detailed error messages

### Reconcile an integration

An endpoint or credential update changes several services in turn: the AgentCore credential provider, the secret, the gateway target (MCP Server and Confluence), the SSM parameters and the integration row. If a step fails, the update puts back the steps that already ran, in reverse order, and returns the original error. If putting a step back also fails, the error starts with the original failure, says `Rolling back also failed`, names what may be out of sync (for example the credential provider or the secret version) and points to `reconcileIntegration`.

Run the `reconcileIntegration(integrationId)` mutation to repair it. It re-derives the credential provider binding and, when the integration has a live gateway target, the target from the stored row and secret. It does not change the secret or the SSM parameters, and it is safe to run again: a second run makes the same calls and writes the row only when something differs.

- Who can run it: the same callers as `updateIntegration` (the `registry:update` permission, held by architects and admins). The integration must belong to the caller's organisation; admins can reconcile any organisation.
- There is no button in the console for it; call it through the GraphQL API.
- If the secret itself is the part that is out of sync, update the integration again with the intended credentials first. Reconcile reads the secret as it is stored.

### Getting Help

If you continue to experience issues:
1. Check the error message in the integration card
2. Review the CloudWatch Logs for detailed error information
3. Consult the service provider's documentation
4. Contact support with the integration ID and error details

---

## Environment Configuration

### Backend Environment Variables

The AgentCore Gateway ID is automatically imported from the Services Stack during deployment. No manual configuration is required in your `backend/.env` file.

If you need to verify the Gateway ID:

```bash
# Get Gateway ID from SSM Parameter Store
aws ssm get-parameter \
  --name /citadel/gateway-id-dev \
  --query Parameter.Value \
  --output text
```

### AWS Credentials

Ensure your AWS credentials are configured:

```bash
# Option 1: Environment variables
export AWS_ACCESS_KEY_ID=your-access-key
export AWS_SECRET_ACCESS_KEY=your-secret-key
export AWS_REGION=us-east-1

# Option 2: AWS CLI configuration
aws configure
```

---

## Best Practices

1. **Use Dedicated Service Accounts:** Create dedicated service accounts or IAM roles for integrations rather than using personal credentials
2. **Principle of Least Privilege:** Grant only the minimum permissions required for the integration to function
3. **Rotate Credentials Regularly:** Update API keys and secrets on a regular schedule
4. **Monitor Integration Health:** Regularly check integration status and test connections
5. **Use Environment-Specific Configurations:** Maintain separate configurations for development, staging, and production environments
6. **Document Custom Configurations:** Keep notes on any custom settings or configurations for your integrations

---

## Additional Resources

- [AWS IAM Best Practices](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html)
- [AWS Lambda Documentation](https://docs.aws.amazon.com/lambda/)
- [AWS Bedrock AgentCore Documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/agents.html)
- [MCP Protocol Specification](https://modelcontextprotocol.io/)
