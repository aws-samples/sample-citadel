/**
 * OrgTrustedAccountsControl — lists an organisation's trusted cross-account
 * ids (CIT-573). An admin adds and removes ids after a confirm step; an
 * architect sees the list read-only; anyone else sees nothing.
 */
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
} from "react";

jest.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));
jest.mock("@/components/ui/input", () => ({
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
jest.mock("@/components/ui/badge", () => ({
  Badge: ({
    children,
    className,
    ...rest
  }: HTMLAttributes<HTMLSpanElement>) => (
    <span className={className} {...rest}>
      {children}
    </span>
  ),
}));
jest.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({
    children,
    open,
  }: {
    children?: ReactNode;
    open?: boolean;
  }) => (open ? <div data-testid="alert-dialog">{children}</div> : null),
  AlertDialogContent: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) => (
    <h2>{children}</h2>
  ),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogAction: ({
    children,
    onClick,
    disabled,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  AlertDialogCancel: ({
    children,
    onClick,
    disabled,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const mockSetTrusted = jest.fn();
jest.mock("@/services/userManagementService", () => ({
  userManagementService: {
    setOrganizationTrustedAccounts: (...args: unknown[]) =>
      mockSetTrusted(...args),
  },
}));

import { OrgTrustedAccountsControl } from "../OrgTrustedAccountsControl";

type Props = Parameters<typeof OrgTrustedAccountsControl>[0];

const baseOrg: Props["org"] = {
  orgId: "org-1",
  name: "Acme",
  trustedCrossAccountIds: ["222222222222", "111111111111"],
};

function renderControl(overrides: Partial<Props> = {}) {
  const onChanged = jest.fn();
  const utils = render(
    <OrgTrustedAccountsControl
      org={baseOrg}
      isAdmin={true}
      onChanged={onChanged}
      {...overrides}
    />,
  );
  return { onChanged, ...utils };
}

function typeId(value: string) {
  fireEvent.change(screen.getByLabelText("Account id to trust for Acme"), {
    target: { value },
  });
}

function clickAdd() {
  fireEvent.click(
    screen.getByRole("button", { name: "Add trusted account for Acme" }),
  );
}

describe("OrgTrustedAccountsControl", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSetTrusted.mockResolvedValue({
      orgId: "org-1",
      name: "Acme",
      trustedCrossAccountIds: ["111111111111", "222222222222", "444455556666"],
    });
  });

  describe("visibility", () => {
    it("renders nothing for a caller who is neither admin nor architect", () => {
      renderControl({ isAdmin: false, isArchitect: false });

      expect(
        screen.queryByTestId("org-trusted-accounts-control"),
      ).not.toBeInTheDocument();
    });

    it("renders for an admin", () => {
      renderControl();

      expect(
        screen.getByTestId("org-trusted-accounts-control"),
      ).toBeInTheDocument();
    });

    it("renders for an architect", () => {
      renderControl({ isAdmin: false, isArchitect: true });

      expect(
        screen.getByTestId("org-trusted-accounts-control"),
      ).toBeInTheDocument();
    });
  });

  describe("list", () => {
    it("shows the trusted account ids in sorted order", () => {
      renderControl();

      const items = within(
        screen.getByTestId("org-trusted-accounts-list"),
      ).getAllByRole("listitem");
      expect(items.map((li) => li.textContent)).toEqual([
        expect.stringContaining("111111111111"),
        expect.stringContaining("222222222222"),
      ]);
    });

    it("says so when the organisation trusts no account", () => {
      renderControl({ org: { ...baseOrg, trustedCrossAccountIds: [] } });

      expect(
        screen.getByTestId("org-trusted-accounts-empty"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("org-trusted-accounts-list"),
      ).not.toBeInTheDocument();
    });

    it("treats a missing list as empty for an admin", () => {
      renderControl({ org: { ...baseOrg, trustedCrossAccountIds: null } });

      expect(
        screen.getByTestId("org-trusted-accounts-empty"),
      ).toBeInTheDocument();
    });

    it("explains the allowlist is an exception, not a safety check", () => {
      renderControl();

      expect(screen.getByTestId("org-trusted-accounts-note")).toHaveTextContent(
        /skips the trust-policy inspection/i,
      );
    });
  });

  describe("architect (read-only)", () => {
    const architect: Partial<Props> = { isAdmin: false, isArchitect: true };

    it("shows the list without an input or any add or remove button", () => {
      renderControl(architect);

      expect(
        screen.getByTestId("org-trusted-accounts-list"),
      ).toBeInTheDocument();
      expect(
        screen.queryByLabelText("Account id to trust for Acme"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /add trusted account/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /remove trusted account/i }),
      ).not.toBeInTheDocument();
    });

    it("says the list is read-only for this role", () => {
      renderControl(architect);

      expect(
        screen.getByTestId("org-trusted-accounts-readonly"),
      ).toBeInTheDocument();
    });

    it("says the list is not available when the server returned none", () => {
      renderControl({
        ...architect,
        org: { ...baseOrg, trustedCrossAccountIds: null },
      });

      expect(
        screen.getByTestId("org-trusted-accounts-unavailable"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("org-trusted-accounts-empty"),
      ).not.toBeInTheDocument();
    });

    it("never calls the service", () => {
      renderControl(architect);

      expect(mockSetTrusted).not.toHaveBeenCalled();
    });
  });

  describe("admin: validation", () => {
    it.each([
      ["letters", "abcdefghijkl"],
      ["11 digits", "12345678901"],
      ["13 digits", "1234567890123"],
      ["digits with a dash", "1234-5678-901"],
      ["an empty value", ""],
    ])("rejects %s without opening the confirm step", (_label, value) => {
      renderControl();

      typeId(value);
      clickAdd();

      expect(screen.getByTestId("org-trusted-account-error")).toHaveTextContent(
        /12-digit/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("rejects an id that is already trusted", () => {
      renderControl();

      typeId("111111111111");
      clickAdd();

      expect(screen.getByTestId("org-trusted-account-error")).toHaveTextContent(
        /already trusted/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("rejects an addition past the 50 account limit", () => {
      const fifty = Array.from({ length: 50 }, (_, i) =>
        String(100000000000 + i),
      );
      renderControl({ org: { ...baseOrg, trustedCrossAccountIds: fifty } });

      typeId("999999999999");
      clickAdd();

      expect(screen.getByTestId("org-trusted-account-error")).toHaveTextContent(
        /at most 50/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("trims surrounding whitespace before validating", () => {
      renderControl();

      typeId("  444455556666  ");
      clickAdd();

      expect(screen.getByTestId("alert-dialog")).toBeInTheDocument();
      expect(
        screen.queryByTestId("org-trusted-account-error"),
      ).not.toBeInTheDocument();
    });

    it("clears the validation error when the input changes", () => {
      renderControl();

      typeId("abc");
      clickAdd();
      expect(
        screen.getByTestId("org-trusted-account-error"),
      ).toBeInTheDocument();

      typeId("444455556666");

      expect(
        screen.queryByTestId("org-trusted-account-error"),
      ).not.toBeInTheDocument();
    });
  });

  describe("admin: add", () => {
    it("asks for confirmation naming the account and the organisation", () => {
      renderControl();

      typeId("444455556666");
      clickAdd();

      const dialog = screen.getByTestId("alert-dialog");
      expect(dialog).toHaveTextContent("444455556666");
      expect(dialog).toHaveTextContent("Acme");
      expect(dialog).toHaveTextContent(/without reading/i);
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("sends nothing when the admin cancels", () => {
      renderControl();

      typeId("444455556666");
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(mockSetTrusted).not.toHaveBeenCalled();
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("sends the full sorted list with the new id and reports the updated organisation", async () => {
      const { onChanged } = renderControl();

      typeId("444455556666");
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Trust account" }));

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mockSetTrusted).toHaveBeenCalledWith("org-1", [
        "111111111111",
        "222222222222",
        "444455556666",
      ]);
      expect(onChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: "org-1",
          trustedCrossAccountIds: [
            "111111111111",
            "222222222222",
            "444455556666",
          ],
        }),
      );
    });

    it("closes the dialog and empties the input after a successful add", async () => {
      renderControl();

      typeId("444455556666");
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Trust account" }));

      await waitFor(() =>
        expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument(),
      );
      expect(screen.getByLabelText("Account id to trust for Acme")).toHaveValue(
        "",
      );
    });

    it("keeps the dialog open and shows the server error when the call fails", async () => {
      mockSetTrusted.mockRejectedValue(new Error("Not authorized"));
      const { onChanged } = renderControl();

      typeId("444455556666");
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Trust account" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-accounts-dialog-error"),
        ).toHaveTextContent("Not authorized"),
      );
      expect(screen.getByTestId("alert-dialog")).toBeInTheDocument();
      expect(onChanged).not.toHaveBeenCalled();
    });

    it("falls back to a generic message when the error has none", async () => {
      mockSetTrusted.mockRejectedValue("boom");
      renderControl();

      typeId("444455556666");
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Trust account" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-accounts-dialog-error"),
        ).toHaveTextContent("Failed to update trusted accounts"),
      );
    });
  });

  describe("admin: remove", () => {
    function clickRemove(id: string) {
      fireEvent.click(
        screen.getByRole("button", {
          name: `Remove trusted account ${id} for Acme`,
        }),
      );
    }

    it("asks for confirmation naming the account before removing", () => {
      renderControl();

      clickRemove("111111111111");

      expect(screen.getByTestId("alert-dialog")).toHaveTextContent(
        "111111111111",
      );
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("sends the list without the removed id", async () => {
      mockSetTrusted.mockResolvedValue({
        orgId: "org-1",
        name: "Acme",
        trustedCrossAccountIds: ["222222222222"],
      });
      const { onChanged } = renderControl();

      clickRemove("111111111111");
      fireEvent.click(screen.getByRole("button", { name: "Remove account" }));

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mockSetTrusted).toHaveBeenCalledWith("org-1", ["222222222222"]);
    });

    it("sends an empty list when the last account is removed", async () => {
      mockSetTrusted.mockResolvedValue({
        orgId: "org-1",
        name: "Acme",
        trustedCrossAccountIds: [],
      });
      renderControl({
        org: { ...baseOrg, trustedCrossAccountIds: ["111111111111"] },
      });

      clickRemove("111111111111");
      fireEvent.click(screen.getByRole("button", { name: "Remove account" }));

      await waitFor(() =>
        expect(mockSetTrusted).toHaveBeenCalledWith("org-1", []),
      );
    });

    it("sends nothing when the admin cancels", () => {
      renderControl();

      clickRemove("111111111111");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("keeps the dialog open and shows the server error when the call fails", async () => {
      mockSetTrusted.mockRejectedValue(new Error("Not authorized"));
      const { onChanged } = renderControl();

      clickRemove("111111111111");
      fireEvent.click(screen.getByRole("button", { name: "Remove account" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-accounts-dialog-error"),
        ).toHaveTextContent("Not authorized"),
      );
      expect(onChanged).not.toHaveBeenCalled();
    });
  });
});
