/* @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppErrorBoundary } from "../src/components/AppErrorBoundary";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // React reports the caught error on the console; it is expected here.
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("explains a render failure and offers a reload instead of a blank page", async () => {
  function BrokenDocument(): never {
    throw new Error("Unexpected token in document");
  }

  await act(async () =>
    root.render(
      <AppErrorBoundary>
        <BrokenDocument />
      </AppErrorBoundary>,
    ),
  );

  const alert = container.querySelector('[data-testid="app-error"]');
  expect(alert?.textContent).toContain("Roughdraft could not show this page");
  expect(alert?.textContent).toContain("Unexpected token in document");
  expect(alert?.getAttribute("role")).toBe("alert");
  expect(
    alert?.querySelector('[data-testid="app-error-reload"]')?.textContent,
  ).toBe("Reload");
});
