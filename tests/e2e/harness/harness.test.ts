import { expect, test } from "vitest";
import { PLAN_VIEWPORTS } from "./browser.ts";

test("qa: plan viewports include mobile, desktop, and large desktop widths", () => {
  expect(PLAN_VIEWPORTS.map((v) => v.label)).toEqual([
    "390x844",
    "1440x900",
    "1920x1080",
  ]);
});
