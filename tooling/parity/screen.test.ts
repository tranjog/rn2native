// node --test "tooling/parity/*.test.ts"
import assert from "node:assert/strict";
import { test } from "node:test";

import { secretBoxes, secretBoxesIdb, secretBoxesXml } from "./screen.ts";

const node = (attrs: string, children = "") => `<node index="0" ${attrs}>${children}</node>`;

test("uiautomator's XML: the window's bounds are the screen, and nodes holding a secret are boxed", () => {
  const xml =
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">" +
    node(
      'text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1280,2856]"',
      node('text="Jo.Tester@Example.dev" resource-id="Login_EmailInput" content-desc="" bounds="[64,900][1216,1040]"') +
        node('text="" resource-id="" content-desc="Signed in as jo.tester@example.dev" bounds="[64,1100][1216,1180]"') +
        node('text="Tom &amp; Jerry &lt;3" resource-id="" content-desc="" bounds="[64,1200][1216,1260]"') +
        `<node index="3" text="SIGN IN" resource-id="Login_SignInButton" content-desc="" bounds="[64,1300][1216,1420]" />`,
    ) +
    "</hierarchy>";
  assert.deepEqual(secretBoxesXml(xml, ["jo.tester@example.dev"]), {
    root: [1280, 2856],
    boxes: [
      [64, 900, 1216, 1040],
      [64, 1100, 1216, 1180],
    ],
  });
  // Escaped text is matched as the screen shows it.
  assert.deepEqual(secretBoxesXml(xml, ["tom & jerry <3"])?.boxes, [[64, 1200, 1216, 1260]]);
});

test("uiautomator's XML without a node is no mask, so the capture falls back to Maestro", () => {
  assert.equal(secretBoxesXml("ERROR: could not get idle state.", ["x"]), null);
  assert.equal(secretBoxesXml("<hierarchy rotation=\"0\"></hierarchy>", ["x"]), null);
});

test("both readers box the same element", () => {
  const csv = "element,depth,bounds\nwindow,0,bounds=[0,0][1280,2856]\nfield jo.tester@example.dev,2,bounds=[64,900][1216,1040]\n";
  const xml = `<hierarchy>${node('text="" bounds="[0,0][1280,2856]"', node('text="jo.tester@example.dev" bounds="[64,900][1216,1040]"'))}</hierarchy>`;
  assert.deepEqual(secretBoxesXml(xml, ["jo.tester@example.dev"]), secretBoxes(csv, ["jo.tester@example.dev"]));
});

const idbNode = (type: string, frame: [number, number, number, number], attrs: Record<string, unknown> = {}) => ({
  type,
  frame: { x: frame[0], y: frame[1], width: frame[2], height: frame[3] },
  AXLabel: null,
  AXValue: null,
  AXUniqueId: null,
  ...attrs,
});

test("idb's tree: the application's frame is the screen, and elements holding a secret are boxed outward", () => {
  const json = JSON.stringify([
    idbNode("Application", [0, 0, 440, 956], { AXLabel: "Mobility Manual" }),
    idbNode("TextField", [30, 450.67, 380, 52], { AXValue: "Jo.Tester@Example.dev", AXUniqueId: "Login_EmailInput" }),
    idbNode("StaticText", [30.5, 520, 200, 20], { AXLabel: "Signed in as jo.tester@example.dev" }),
    idbNode("Button", [30, 600, 380, 52], { AXLabel: "SIGN IN", AXUniqueId: "Login_SignInButton" }),
  ]);
  assert.deepEqual(secretBoxesIdb(json, ["jo.tester@example.dev"]), {
    root: [440, 956],
    boxes: [
      [30, 450, 410, 503],
      [30, 520, 231, 540],
    ],
  });
});

test("idb output that can't clear the frame reads as no tree: Maestro takes over", () => {
  assert.equal(secretBoxesIdb("Error: no companion", ["x"]), null);
  assert.equal(secretBoxesIdb("{}", ["x"]), null);
  assert.equal(secretBoxesIdb(JSON.stringify([idbNode("Application", [0, 0, 440, 956])]), ["x"]), null);
  assert.equal(secretBoxesIdb(JSON.stringify([idbNode("Button", [0, 0, 10, 10]), idbNode("Button", [0, 20, 10, 10])]), ["x"]), null);
});
