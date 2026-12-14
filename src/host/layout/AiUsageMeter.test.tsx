/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { AiUsageMeter, AiUsageRow } from "./AiUsageMeter";
import { useAppStore } from "../state/appStore";
import { defaultPalette } from "../../shared/palette";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

beforeEach(() => {
  cleanup();
  invoke.mockReset();
  useAppStore.setState({
    palette: defaultPalette,
    aiUsageMeterEnabled: true,
    aiUsageFilePath: "",
    aiProvider: "claude-cli",
  });
});

describe("AiUsageRow", () => {
  it("shows remaining percent with a fill to that width", () => {
    render(<AiUsageRow row={{ label: "AI", pctUsed: 37 }} />);
    expect(screen.getByText("AI 63%:")).toBeTruthy();
    expect(screen.getByTestId("usage-fill").style.width).toBe("63%");
  });
});

describe("AiUsageMeter", () => {
  it("renders nothing when disabled", () => {
    useAppStore.setState({ aiUsageMeterEnabled: false });
    const { container } = render(<AiUsageMeter />);
    expect(container.innerHTML).toBe("");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("stacks the claude rows", async () => {
    invoke.mockResolvedValue([
      { label: "5h", pctUsed: 20 },
      { label: "7d", pctUsed: 37 },
      { label: "Fable", pctUsed: 59 },
    ]);
    render(<AiUsageMeter />);
    await waitFor(() => expect(screen.getByText("Fable 41%:")).toBeTruthy());
    expect(screen.getByText("5h 80%:")).toBeTruthy();
    expect(screen.getByText("7d 63%:")).toBeTruthy();
  });

  it("shows AI -- when claude is unavailable", async () => {
    invoke.mockRejectedValue("Claude token expired, run claude");
    render(<AiUsageMeter />);
    await waitFor(() => expect(screen.getByText("AI --")).toBeTruthy());
  });

  it("uses the override file when set", async () => {
    useAppStore.setState({ aiUsageFilePath: "C:\\u.json", aiProvider: "openai-api" });
    invoke.mockResolvedValue(JSON.stringify({ limit: 100, current: 10 }));
    render(<AiUsageMeter />);
    await waitFor(() => expect(screen.getByText("AI 90%:")).toBeTruthy());
  });
});
