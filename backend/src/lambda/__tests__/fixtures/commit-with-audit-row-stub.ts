/**
 * Test stand-in for commitWithAuditRow (CIT-698) in suites that mock the
 * governance-ledger writer and are about something else (publishing, an
 * app import). The real function sends the mutation and the ledger row as one
 * TransactWriteItems call; this stub sends the mutation through the mocked
 * DocumentClient as its own command, then records the ledger row through the
 * suite's own writeAuditRow mock, so each suite's existing assertions on the
 * mutation and on the row keep their meaning. The atomic behaviour itself is
 * covered by utils/__tests__/governance-ledger-writer-atomic.test.ts and
 * workflow-resolver-publish-atomic-audit.test.ts, which run the real writer.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

type Mutation = {
  Update?: ConstructorParameters<typeof UpdateCommand>[0];
  Put?: ConstructorParameters<typeof PutCommand>[0];
  Delete?: ConstructorParameters<typeof DeleteCommand>[0];
};

export function commitViaSeparateCalls(
  writeAuditRow: (input: unknown) => Promise<unknown>,
): (input: unknown, mutation: Mutation) => Promise<unknown> {
  return async (input, mutation) => {
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    if (mutation.Update) await client.send(new UpdateCommand(mutation.Update));
    else if (mutation.Put) await client.send(new PutCommand(mutation.Put));
    else if (mutation.Delete)
      await client.send(new DeleteCommand(mutation.Delete));
    return writeAuditRow(input);
  };
}
