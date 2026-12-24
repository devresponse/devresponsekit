// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithIntl } from "../helpers/render-with-intl";

/** The two screens of connecting an app (ADR-0004): the decision and the list. */
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/en/app/account/connected-apps",
}));
const confirm = vi.fn();
vi.mock("@/components/ui/dialog-manager", () => ({ useDialogs: () => ({ confirm }) }));

import { ApprovalForm } from "@/app/[locale]/(auth)/connect/approve/_approval-form";
import { ConnectedAppsPanel } from "@/app/[locale]/(secure)/app/account/connected-apps/_connected-apps-panel";

const fetchMock = vi.fn();
const answer = (status: number, body: unknown = {}) =>
  fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  refresh.mockReset();
  confirm.mockReset().mockResolvedValue(true);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("ApprovalForm", () => {
  // jsdom navigates only within the document, so the app's address is a hash.
  const NEXT = "#code-from-provider";

  it.each([
    ["Approve", true],
    ["Cancel", false],
  ])("%s sends the signed query untouched and follows the answer", async (button, accept) => {
    window.history.replaceState(null, "", "/en/connect/approve?client_id=a%2Fb&sig=x%2By");
    answer(200, { url: NEXT });
    renderWithIntl(<ApprovalForm />);
    await userEvent.click(screen.getByRole("button", { name: button }));

    await waitFor(() => expect(window.location.hash).toBe(NEXT));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/account/connected-apps");
    expect(JSON.parse(init.body)).toEqual({ accept, query: "client_id=a%2Fb&sig=x%2By" });
    // The browser is leaving: a second press must not answer twice.
    expect(screen.getByRole("button", { name: button })).toBeDisabled();
  });

  it("says an expired request must be started again from the app", async () => {
    answer(400, { error: "approval_expired" });
    renderWithIntl(<ApprovalForm />);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/expired/);
  });

  it("reports a failure and lets the person try again", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    renderWithIntl(<ApprovalForm />);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be saved/);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });
});

describe("ConnectedAppsPanel", () => {
  const app = {
    id: "consent/1",
    name: "Claude",
    host: "claude.ai",
    approvedAt: "2026-12-24T00:00:00.000Z",
    services: ["Notes"],
    permissions: ["Write notes"],
  };

  it("shows who vouches for each app and what it may do", () => {
    renderWithIntl(<ConnectedAppsPanel apps={[app]} />);
    expect(screen.getByText("claude.ai · Notes")).toBeInTheDocument();
    expect(screen.getByText("Write notes")).toBeInTheDocument();
  });

  it("says so when there are none", () => {
    renderWithIntl(<ConnectedAppsPanel apps={[]} />);
    expect(screen.getByText("You haven't connected any apps.")).toBeInTheDocument();
  });

  it.each([200, 404])(
    "disconnects after a confirmation and reloads the list (%i)",
    async (code) => {
      answer(code);
      renderWithIntl(<ConnectedAppsPanel apps={[app]} />);
      await userEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/account/connected-apps/consent%2F1",
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("does nothing when the person changes their mind", async () => {
    confirm.mockResolvedValue(false);
    renderWithIntl(<ConnectedAppsPanel apps={[app]} />);
    await userEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["refused", "offline"])("keeps the app and says so when it fails (%s)", async (how) => {
    if (how === "offline") fetchMock.mockRejectedValue(new Error("offline"));
    else answer(500);
    renderWithIntl(<ConnectedAppsPanel apps={[app]} />);
    await userEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not disconnect/);
    expect(refresh).not.toHaveBeenCalled();
  });
});
