/**
 * OrgTrustedAccountsControl — an organisation's registered cross-account role
 * ARNs (CIT-651, replacing the account ids of CIT-573). An admin adds and
 * removes exact role ARNs after a confirm step; an architect sees the list
 * read-only; anyone else sees nothing. Account ids stored by the earlier
 * allowlist are shown as no longer in effect.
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
    setOrganizationTrustedRoleArns: (...args: unknown[]) =>
      mockSetTrusted(...args),
  },
}));

import { OrgTrustedAccountsControl } from "../OrgTrustedAccountsControl";

type Props = Parameters<typeof OrgTrustedAccountsControl>[0];

const ARN_A = "arn:aws:iam::111111111111:role/citadel-access";
const ARN_B = "arn:aws:iam::222222222222:role/team/citadel-access";
const ARN_NEW = "arn:aws:iam::444455556666:role/citadel-access";

const baseOrg: Props["org"] = {
  orgId: "org-1",
  name: "Acme",
  trustedCrossAccountRoleArns: [ARN_B, ARN_A],
  trustedCrossAccountIds: [],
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

function typeArn(value: string) {
  fireEvent.change(screen.getByLabelText("Role ARN to register for Acme"), {
    target: { value },
  });
}

function clickAdd() {
  fireEvent.click(
    screen.getByRole("button", { name: "Register role ARN for Acme" }),
  );
}

describe("OrgTrustedAccountsControl", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSetTrusted.mockResolvedValue({
      orgId: "org-1",
      name: "Acme",
      trustedCrossAccountRoleArns: [ARN_A, ARN_B, ARN_NEW],
    });
  });

  describe("visibility", () => {
    it("renders nothing for a caller who is neither admin nor architect", () => {
      renderControl({ isAdmin: false, isArchitect: false });

      expect(
        screen.queryByTestId("org-trusted-roles-control"),
      ).not.toBeInTheDocument();
    });

    it("renders for an admin", () => {
      renderControl();

      expect(
        screen.getByTestId("org-trusted-roles-control"),
      ).toBeInTheDocument();
    });

    it("renders for an architect", () => {
      renderControl({ isAdmin: false, isArchitect: true });

      expect(
        screen.getByTestId("org-trusted-roles-control"),
      ).toBeInTheDocument();
    });
  });

  describe("list", () => {
    it("shows the registered role ARNs in sorted order", () => {
      renderControl();

      const items = within(
        screen.getByTestId("org-trusted-roles-list"),
      ).getAllByRole("listitem");
      expect(items.map((li) => li.textContent)).toEqual([
        expect.stringContaining(ARN_A),
        expect.stringContaining(ARN_B),
      ]);
    });

    it("says so when the organisation has registered no role", () => {
      renderControl({
        org: { ...baseOrg, trustedCrossAccountRoleArns: [] },
      });

      expect(screen.getByTestId("org-trusted-roles-empty")).toHaveTextContent(
        /every cross-account role is inspected/i,
      );
      expect(
        screen.queryByTestId("org-trusted-roles-list"),
      ).not.toBeInTheDocument();
    });

    it("treats a missing list as empty for an admin", () => {
      renderControl({
        org: { ...baseOrg, trustedCrossAccountRoleArns: null },
      });

      expect(screen.getByTestId("org-trusted-roles-empty")).toBeInTheDocument();
    });

    it("explains that only the exact role is exempt, not its account", () => {
      renderControl();

      const note = screen.getByTestId("org-trusted-roles-note");
      expect(note).toHaveTextContent(/skips the trust-policy inspection/i);
      expect(note).toHaveTextContent(/only these exact roles/i);
      expect(note).toHaveTextContent(/other roles in the same account/i);
    });
  });

  describe("stored account entries (no longer in effect)", () => {
    const legacyOrg: Props["org"] = {
      ...baseOrg,
      trustedCrossAccountIds: ["444455556666", "111111111111"],
    };

    it("lists them, sorted, as no longer in effect", () => {
      renderControl({ org: legacyOrg });

      const legacy = screen.getByTestId("org-trusted-legacy");
      expect(legacy).toHaveTextContent(/no longer in effect/i);
      const items = within(legacy).getAllByRole("listitem");
      expect(items.map((li) => li.textContent)).toEqual([
        "111111111111",
        "444455556666",
      ]);
    });

    it("tells the admin to register role ARNs instead", () => {
      renderControl({ org: legacyOrg });

      expect(screen.getByTestId("org-trusted-legacy")).toHaveTextContent(
        /register the role ARNs instead/i,
      );
      expect(screen.getByTestId("org-trusted-legacy")).toHaveTextContent(
        /inspected again/i,
      );
    });

    it("offers no remove or add action for a stored account entry", () => {
      renderControl({ org: legacyOrg });

      const legacy = screen.getByTestId("org-trusted-legacy");
      expect(within(legacy).queryAllByRole("button")).toHaveLength(0);
    });

    it("is absent when no account entry is stored", () => {
      renderControl();

      expect(
        screen.queryByTestId("org-trusted-legacy"),
      ).not.toBeInTheDocument();
    });

    it("is absent when the server returned no list (non-admin)", () => {
      renderControl({
        isAdmin: false,
        isArchitect: true,
        org: { ...baseOrg, trustedCrossAccountIds: null },
      });

      expect(
        screen.queryByTestId("org-trusted-legacy"),
      ).not.toBeInTheDocument();
    });

    it("does not count toward the registered list or the limit", () => {
      renderControl({ org: legacyOrg });

      expect(
        within(screen.getByTestId("org-trusted-roles-list")).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(2);
    });
  });

  describe("architect (read-only)", () => {
    const architect: Partial<Props> = { isAdmin: false, isArchitect: true };

    it("shows the list without an input or any add or remove button", () => {
      renderControl(architect);

      expect(screen.getByTestId("org-trusted-roles-list")).toBeInTheDocument();
      expect(
        screen.queryByLabelText("Role ARN to register for Acme"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /register role arn/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /remove registered role/i }),
      ).not.toBeInTheDocument();
    });

    it("says the list is read-only for this role", () => {
      renderControl(architect);

      expect(
        screen.getByTestId("org-trusted-roles-readonly"),
      ).toBeInTheDocument();
    });

    it("says the list is not available when the server returned none", () => {
      renderControl({
        ...architect,
        org: { ...baseOrg, trustedCrossAccountRoleArns: null },
      });

      expect(
        screen.getByTestId("org-trusted-roles-unavailable"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("org-trusted-roles-empty"),
      ).not.toBeInTheDocument();
    });

    it("never calls the service", () => {
      renderControl(architect);

      expect(mockSetTrusted).not.toHaveBeenCalled();
    });
  });

  describe("admin: validation", () => {
    it.each([
      ["a bare account id", "444455556666"],
      ["a wildcard role name", "arn:aws:iam::444455556666:role/*"],
      ["a trailing wildcard", "arn:aws:iam::444455556666:role/citadel-*"],
      ["a wildcard account", "arn:aws:iam::*:role/x"],
      ["the account root", "arn:aws:iam::444455556666:root"],
      ["a user ARN", "arn:aws:iam::444455556666:user/x"],
      ["another service", "arn:aws:s3:::bucket"],
      ["an 11-digit account", "arn:aws:iam::44445555666:role/x"],
      ["a 13-digit account", "arn:aws:iam::4444555566667:role/x"],
      ["a dot-dot path segment", "arn:aws:iam::444455556666:role/a/../x"],
      ["an empty role name", "arn:aws:iam::444455556666:role/"],
      ["an empty value", ""],
    ])("rejects %s without opening the confirm step", (_label, value) => {
      renderControl();

      typeArn(value);
      clickAdd();

      expect(screen.getByTestId("org-trusted-role-error")).toHaveTextContent(
        /full IAM role ARN/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it.each([
      ["a path", "arn:aws:iam::444455556666:role/team/env/citadel-access"],
      ["the aws-cn partition", "arn:aws-cn:iam::444455556666:role/x"],
      ["the aws-us-gov partition", "arn:aws-us-gov:iam::444455556666:role/x"],
    ])("accepts %s", (_label, value) => {
      renderControl();

      typeArn(value);
      clickAdd();

      expect(screen.getByTestId("alert-dialog")).toBeInTheDocument();
      expect(
        screen.queryByTestId("org-trusted-role-error"),
      ).not.toBeInTheDocument();
    });

    it("rejects a role that is already registered", () => {
      renderControl();

      typeArn(ARN_A);
      clickAdd();

      expect(screen.getByTestId("org-trusted-role-error")).toHaveTextContent(
        /already registered/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("rejects an addition past the 50 role limit", () => {
      const fifty = Array.from(
        { length: 50 },
        (_, i) => `arn:aws:iam::111111111111:role/citadel-${i}`,
      );
      renderControl({
        org: { ...baseOrg, trustedCrossAccountRoleArns: fifty },
      });

      typeArn(ARN_NEW);
      clickAdd();

      expect(screen.getByTestId("org-trusted-role-error")).toHaveTextContent(
        /at most 50/i,
      );
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("trims surrounding whitespace before validating", () => {
      renderControl();

      typeArn(`  ${ARN_NEW}  `);
      clickAdd();

      expect(screen.getByTestId("alert-dialog")).toBeInTheDocument();
    });

    it("clears the validation error when the input changes", () => {
      renderControl();

      typeArn("abc");
      clickAdd();
      expect(screen.getByTestId("org-trusted-role-error")).toBeInTheDocument();

      typeArn(ARN_NEW);

      expect(
        screen.queryByTestId("org-trusted-role-error"),
      ).not.toBeInTheDocument();
    });
  });

  describe("admin: add", () => {
    it("asks for confirmation naming the role and the organisation", () => {
      renderControl();

      typeArn(ARN_NEW);
      clickAdd();

      const dialog = screen.getByTestId("alert-dialog");
      expect(dialog).toHaveTextContent(ARN_NEW);
      expect(dialog).toHaveTextContent("Acme");
      expect(dialog).toHaveTextContent(/without reading/i);
      expect(dialog).toHaveTextContent(/other roles in that account/i);
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("sends nothing when the admin cancels", () => {
      renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(mockSetTrusted).not.toHaveBeenCalled();
      expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument();
    });

    it("sends the full sorted list with the new ARN and reports the updated organisation", async () => {
      const { onChanged } = renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Register role" }));

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mockSetTrusted).toHaveBeenCalledWith("org-1", [
        ARN_A,
        ARN_B,
        ARN_NEW,
      ]);
      expect(onChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: "org-1",
          trustedCrossAccountRoleArns: [ARN_A, ARN_B, ARN_NEW],
        }),
      );
    });

    it("never calls the retired account mutation", async () => {
      const { onChanged } = renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Register role" }));

      await waitFor(() => expect(onChanged).toHaveBeenCalled());
      expect(mockSetTrusted).toHaveBeenCalledTimes(1);
    });

    it("closes the dialog and empties the input after a successful add", async () => {
      renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Register role" }));

      await waitFor(() =>
        expect(screen.queryByTestId("alert-dialog")).not.toBeInTheDocument(),
      );
      expect(
        screen.getByLabelText("Role ARN to register for Acme"),
      ).toHaveValue("");
    });

    it("keeps the dialog open and shows the server error when the call fails", async () => {
      mockSetTrusted.mockRejectedValue(new Error("Not authorized"));
      const { onChanged } = renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Register role" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-roles-dialog-error"),
        ).toHaveTextContent("Not authorized"),
      );
      expect(screen.getByTestId("alert-dialog")).toBeInTheDocument();
      expect(onChanged).not.toHaveBeenCalled();
    });

    it("falls back to a generic message when the error has none", async () => {
      mockSetTrusted.mockRejectedValue("boom");
      renderControl();

      typeArn(ARN_NEW);
      clickAdd();
      fireEvent.click(screen.getByRole("button", { name: "Register role" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-roles-dialog-error"),
        ).toHaveTextContent("Failed to update registered roles"),
      );
    });
  });

  describe("admin: remove", () => {
    function clickRemove(arn: string) {
      fireEvent.click(
        screen.getByRole("button", {
          name: `Remove registered role ${arn} for Acme`,
        }),
      );
    }

    it("asks for confirmation naming the role before removing", () => {
      renderControl();

      clickRemove(ARN_A);

      const dialog = screen.getByTestId("alert-dialog");
      expect(dialog).toHaveTextContent(ARN_A);
      expect(dialog).toHaveTextContent(/inspect the trust policy/i);
      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("sends the list without the removed ARN", async () => {
      mockSetTrusted.mockResolvedValue({
        orgId: "org-1",
        name: "Acme",
        trustedCrossAccountRoleArns: [ARN_B],
      });
      const { onChanged } = renderControl();

      clickRemove(ARN_A);
      fireEvent.click(screen.getByRole("button", { name: "Remove role" }));

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mockSetTrusted).toHaveBeenCalledWith("org-1", [ARN_B]);
    });

    it("sends an empty list when the last role is removed", async () => {
      mockSetTrusted.mockResolvedValue({
        orgId: "org-1",
        name: "Acme",
        trustedCrossAccountRoleArns: [],
      });
      renderControl({
        org: { ...baseOrg, trustedCrossAccountRoleArns: [ARN_A] },
      });

      clickRemove(ARN_A);
      fireEvent.click(screen.getByRole("button", { name: "Remove role" }));

      await waitFor(() =>
        expect(mockSetTrusted).toHaveBeenCalledWith("org-1", []),
      );
    });

    it("sends nothing when the admin cancels", () => {
      renderControl();

      clickRemove(ARN_A);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(mockSetTrusted).not.toHaveBeenCalled();
    });

    it("keeps the dialog open and shows the server error when the call fails", async () => {
      mockSetTrusted.mockRejectedValue(new Error("Not authorized"));
      const { onChanged } = renderControl();

      clickRemove(ARN_A);
      fireEvent.click(screen.getByRole("button", { name: "Remove role" }));

      await waitFor(() =>
        expect(
          screen.getByTestId("org-trusted-roles-dialog-error"),
        ).toHaveTextContent("Not authorized"),
      );
      expect(onChanged).not.toHaveBeenCalled();
    });
  });
});
