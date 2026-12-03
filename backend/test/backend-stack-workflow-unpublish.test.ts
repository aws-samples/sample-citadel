import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

// Ensure asset directories exist for CDK synthesis
const assetDirs = [
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

describe("BackendStack — unpublishWorkflow AppSync wiring", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackUnpublish", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  });

  function mutationResolver(fieldName: string) {
    return Object.values(
      template.findResources("AWS::AppSync::Resolver", {
        Properties: { TypeName: "Mutation", FieldName: fieldName },
      }),
    );
  }

  test("exactly one Mutation.unpublishWorkflow resolver exists", () => {
    expect(mutationResolver("unpublishWorkflow")).toHaveLength(1);
  });

  test("it runs on the same data source as publishWorkflow (the workflow resolver Lambda)", () => {
    const [unpublish] = mutationResolver("unpublishWorkflow");
    const [publish] = mutationResolver("publishWorkflow");
    expect(unpublish.Properties.DataSourceName).toBeDefined();
    expect(unpublish.Properties.DataSourceName).toEqual(
      publish.Properties.DataSourceName,
    );
  });

  test("it uses the same Lambda request and response templates as publishWorkflow", () => {
    const [unpublish] = mutationResolver("unpublishWorkflow");
    const [publish] = mutationResolver("publishWorkflow");
    expect(unpublish.Properties.RequestMappingTemplate).toEqual(
      publish.Properties.RequestMappingTemplate,
    );
    expect(unpublish.Properties.ResponseMappingTemplate).toEqual(
      publish.Properties.ResponseMappingTemplate,
    );
  });
});
