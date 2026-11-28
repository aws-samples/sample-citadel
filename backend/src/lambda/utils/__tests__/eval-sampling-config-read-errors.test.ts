/**
 * getEvalSamplingConfig keeps its documented privacy-safe degradation (any
 * read failure => "not opted in" => undefined) but must make the failure
 * visible: log at error with error.name and emit the BestEffortReadFailed
 * metric. (Class 2: best-effort.)
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { getEvalSamplingConfig } from "../eval-sampling-config";

const ddbMock = mockClient(DynamoDBDocumentClient);

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

describe("getEvalSamplingConfig — read errors are visible", () => {
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "%s => undefined (not opted in), logs error.name, emits the metric",
    async (name) => {
      ddbMock.on(GetCommand).rejects(named(name));

      await expect(
        getEvalSamplingConfig("tbl", "org-1"),
      ).resolves.toBeUndefined();

      expect(JSON.stringify(errorSpy.mock.calls)).toContain(name);
      expect(JSON.stringify(errorSpy.mock.calls)).toContain(
        "eval-sampling-config",
      );
      const emfLine = logSpy.mock.calls
        .map((c) => c[0])
        .find(
          (l) => typeof l === "string" && l.includes("BestEffortReadFailed"),
        );
      expect(emfLine).toBeDefined();
    },
  );

  test("missing row still returns undefined without emitting the failure metric", async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(
      getEvalSamplingConfig("tbl", "org-1"),
    ).resolves.toBeUndefined();
    const emfLine = logSpy.mock.calls
      .map((c) => c[0])
      .find((l) => typeof l === "string" && l.includes("BestEffortReadFailed"));
    expect(emfLine).toBeUndefined();
  });
});
