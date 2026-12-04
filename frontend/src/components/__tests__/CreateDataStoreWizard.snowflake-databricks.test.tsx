/**
 * CreateDataStoreWizard: Snowflake and Databricks (CIT-592).
 *
 * Both are external SaaS stores. The wizard skips the provision-mode step for
 * them, asks for the fields the adapters require, and routes username,
 * password and token into the `credentials` bag so they reach Secrets Manager
 * instead of the stored config.
 */
import "@testing-library/jest-dom";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CreateDataStoreWizard } from "../CreateDataStoreWizard";
import {
  DataStoreType,
  DataStoreCategory,
  DataStoreProvisionMode,
  DATA_STORE_TYPE_META,
  datastoreService,
} from "../../services/datastoreService";

jest.mock("../../services/datastoreService", () => {
  const actual = jest.requireActual("../../services/datastoreService");
  return {
    ...actual,
    datastoreService: {
      ...actual.datastoreService,
      createDataStore: jest.fn(),
    },
  };
});

const createDataStore = datastoreService.createDataStore as jest.Mock;

function renderWizard() {
  const onCreated = jest.fn();
  render(
    <CreateDataStoreWizard
      open
      onOpenChange={jest.fn()}
      orgId="org-1"
      onCreated={onCreated}
    />,
  );
  return { onCreated };
}

function openConfigStep(displayName: string) {
  fireEvent.click(
    screen.getByRole("button", { name: new RegExp(displayName) }),
  );
  fireEvent.click(screen.getByRole("button", { name: /Next/ }));
}

function fill(id: string, value: string) {
  fireEvent.change(document.getElementById(id) as HTMLInputElement, {
    target: { value },
  });
}

beforeEach(() => {
  createDataStore.mockReset();
  createDataStore.mockResolvedValue({ dataStoreId: "ds-1" });
});

describe("DATA_STORE_TYPE_META for Snowflake and Databricks", () => {
  test.each([DataStoreType.SNOWFLAKE, DataStoreType.DATABRICKS])(
    "%s is an external data warehouse entry",
    (type) => {
      const meta = DATA_STORE_TYPE_META[type];
      expect(meta.category).toBe(DataStoreCategory.DATA_WAREHOUSE);
      expect(meta.isAws).toBe(false);
      expect(meta.defaultFeatures.length).toBeGreaterThan(0);
    },
  );
});

describe("CreateDataStoreWizard Snowflake", () => {
  test("lists Snowflake and skips the provision-mode step", () => {
    renderWizard();
    openConfigStep("Snowflake");
    expect(screen.getByText("Configure Data Store")).toBeInTheDocument();
  });

  test("asks for the adapter fields", () => {
    renderWizard();
    openConfigStep("Snowflake");
    for (const key of [
      "accountIdentifier",
      "warehouse",
      "database",
      "schema",
      "username",
      "password",
    ]) {
      expect(document.getElementById(`cfg-${key}`)).not.toBeNull();
    }
    expect(
      (document.getElementById("cfg-password") as HTMLInputElement).type,
    ).toBe("password");
  });

  test("sends username and password in credentials and the rest in config", async () => {
    const { onCreated } = renderWizard();
    openConfigStep("Snowflake");
    fill("ds-name", "sf-store");
    fill("cfg-accountIdentifier", "myorg-acct");
    fill("cfg-warehouse", "COMPUTE_WH");
    fill("cfg-database", "MY_DB");
    fill("cfg-username", "svc");
    fill("cfg-password", "pw");
    fireEvent.click(screen.getByRole("button", { name: /Create Data Store/ }));

    await waitFor(() => expect(createDataStore).toHaveBeenCalledTimes(1));
    const input = createDataStore.mock.calls[0][0];
    expect(input.type).toBe(DataStoreType.SNOWFLAKE);
    expect(input.category).toBe(DataStoreCategory.DATA_WAREHOUSE);
    expect(input.provisionMode).toBe(DataStoreProvisionMode.CONNECT_EXISTING);
    expect(JSON.parse(input.config)).toEqual({
      accountIdentifier: "myorg-acct",
      warehouse: "COMPUTE_WH",
      database: "MY_DB",
    });
    expect(JSON.parse(input.credentials)).toEqual({
      username: "svc",
      password: "pw",
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
  });
});

describe("CreateDataStoreWizard Databricks", () => {
  test("asks for host, HTTP path and token", () => {
    renderWizard();
    openConfigStep("Databricks");
    for (const key of ["host", "httpPath", "token"]) {
      expect(document.getElementById(`cfg-${key}`)).not.toBeNull();
    }
    expect(
      (document.getElementById("cfg-token") as HTMLInputElement).type,
    ).toBe("password");
  });

  test("sends the token in credentials and host and httpPath in config", async () => {
    renderWizard();
    openConfigStep("Databricks");
    fill("ds-name", "dbx-store");
    fill("cfg-host", "ws.cloud.databricks.com");
    fill("cfg-httpPath", "/sql/1.0/warehouses/abc");
    fill("cfg-token", "dapi-token");
    fireEvent.click(screen.getByRole("button", { name: /Create Data Store/ }));

    await waitFor(() => expect(createDataStore).toHaveBeenCalledTimes(1));
    const input = createDataStore.mock.calls[0][0];
    expect(input.type).toBe(DataStoreType.DATABRICKS);
    expect(JSON.parse(input.config)).toEqual({
      host: "ws.cloud.databricks.com",
      httpPath: "/sql/1.0/warehouses/abc",
    });
    expect(JSON.parse(input.credentials)).toEqual({ token: "dapi-token" });
  });

  test("requires the token before submitting", async () => {
    renderWizard();
    openConfigStep("Databricks");
    fill("ds-name", "dbx-store");
    fill("cfg-host", "ws.cloud.databricks.com");
    fill("cfg-httpPath", "/sql/1.0/warehouses/abc");
    fireEvent.click(screen.getByRole("button", { name: /Create Data Store/ }));

    expect(
      await screen.findByText(/Please fill in:.*Access Token/),
    ).toBeInTheDocument();
    expect(createDataStore).not.toHaveBeenCalled();
  });
});
