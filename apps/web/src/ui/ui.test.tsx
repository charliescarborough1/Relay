import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog, ICON_PATHS, Icon, Logo, type IconName } from "./index.ts";

describe("ui: primitives", () => {
  test("renders all ported SVG icons and brand logo", () => {
    const names = Object.keys(ICON_PATHS) as IconName[];
    expect(names.length).toBeGreaterThanOrEqual(25);
    for (const name of names) {
      const html = renderToStaticMarkup(<Icon name={name} className="test-cls" />);
      expect(html).toContain("<svg");
      expect(html).toContain('aria-hidden="true"');
      expect(html).toContain("test-cls");
    }
    const logoHtml = renderToStaticMarkup(<Logo />);
    expect(logoHtml).toContain("<svg");
    expect(logoHtml).toContain("viewBox=\"0 0 28 28\"");
  });

  test("Dialog renders modal and drawer variants when open and nothing when closed", () => {
    const closed = renderToStaticMarkup(
      <Dialog open={false} title="Hidden" onClose={() => {}}>
        <p>Body</p>
      </Dialog>,
    );
    expect(closed).toBe("");

    const modal = renderToStaticMarkup(
      <Dialog open title="Edit role" onClose={() => {}}>
        <p>Form body</p>
      </Dialog>,
    );
    expect(modal).toContain('class="relay-dialog"');
    expect(modal).toContain("Edit role");
    expect(modal).toContain("Form body");

    const drawer = renderToStaticMarkup(
      <Dialog open title="Task drawer" drawer onClose={() => {}}>
        <p>Thread</p>
      </Dialog>,
    );
    expect(drawer).toContain('class="relay-dialog drawer"');
    expect(drawer).toContain("Task drawer");
  });
});
