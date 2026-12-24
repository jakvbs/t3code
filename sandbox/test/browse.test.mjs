import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodeTest from "node:test";
import { browseRequest } from "../browse.mjs";

const executable = NodeOS.homedir() + "/.local/bin/browse";

NodeTest.test("only the restricted browser surface is advertised", () => {
  for (const args of [[], ["--help"], ["tools"], ["fill", "--help"]]) {
    const { help } = browseRequest(args);
    NodeAssert.match(help, /fill/);
    NodeAssert.doesNotMatch(help, /execute|upload|--output|install/);
  }
  for (const args of [["status"], ["status", "--json"]])
    NodeAssert.deepEqual(browseRequest(args).args, [executable, ...args]);
});

NodeTest.test("page calls reach the Rust CLI as one validated JSON argument", () => {
  const url = "https://example.com/a?b=c&d=e";
  const fields = [
    { ref: "f1a5", checked: true },
    { selector: "#title", value: "Hello" },
  ];
  for (const [args, expected] of [
    [["tabs"], {}],
    [["tabs", "new", url, "--id", "work-mail"], { action: "new", url, id: "work-mail" }],
    [["tabs", "close", "--tab=42"], { action: "close", tab: "42" }],
    [["navigate", url, "--wait-until", "settle"], { url, waitUntil: "settle" }],
    [["navigate", "back", "--tab", "42"], { tab: "42", action: "back" }],
    [
      ["--tab", "42", "snapshot", "--no-compact", "--maxItems=20"],
      { tab: "42", compact: false, maxItems: 20 },
    ],
    [["click", "e12", "--tab", "work-mail"], { tab: "work-mail", ref: "e12" }],
    [["fill", "e5", "hello", "--tab", "42"], { tab: "42", ref: "e5", value: "hello" }],
    [["fill", "--tab", "42", "--fields", JSON.stringify(fields)], { tab: "42", fields }],
    [
      ["fill", "--json", JSON.stringify({ tab: 42, fields }), "--submit"],
      { tab: 42, fields, submit: true },
    ],
    [
      ["type", "--tab=0", "--text=--output=/a file\n--file"],
      { tab: "0", text: "--output=/a file\n--file" },
    ],
    [["press", "Enter", "--tab=42"], { tab: "42", key: "Enter" }],
    [["select", "e2", "blue", "--tab=42"], { tab: "42", ref: "e2", values: "blue" }],
    [["hover", "--tab=42", "--x=40", "--y=50"], { tab: "42", x: 40, y: 50 }],
    [["drag", "e1", "e2", "--tab=42"], { tab: "42", from: "e1", to: "e2" }],
    [["scroll", "--tab", "42", "--deltaY", "-300"], { tab: "42", deltaY: -300 }],
    [["wait-for", "--tab=42", "--load", "settle"], { tab: "42", load: "settle" }],
    [["dialog", "dismiss", "--tab=42"], { tab: "42", action: "dismiss" }],
    [["handoff", "Continue", "--tab=42"], { tab: "42", message: "Continue" }],
  ]) {
    const {
      args: [program, tool, flag, json, ...rest],
    } = browseRequest(args);
    NodeAssert.equal(program, executable);
    NodeAssert.equal(tool, args[0] === "--tab" ? "snapshot" : args[0].replace("-", "_"));
    NodeAssert.equal(flag, "--json");
    NodeAssert.deepEqual(rest, []);
    NodeAssert.deepEqual(JSON.parse(json), expected);
  }
});

NodeTest.test("CLI mode changes, file operations and undeclared arguments are refused", () => {
  for (const args of [
    ["/bin/sh", "-c", "true"],
    ["exec", "--", "test"],
    ["serve"],
    ["install"],
    ["update"],
    ["pair", "--list"],
    ["settings"],
    ["mcp"],
    ["firefox"],
    ["--tab=1", "restart"],
    ["execute", "--file", "-"],
    ["execute", "--code", "browse.upload({})"],
    ["eval", "1"],
    ["webmcp", "call"],
    ["upload", "--files", "/tmp/file"],
    ["screenshot", "--tab", "12"],
    ["status", "--json", "{}"],
    ["tools", "--output=a"],
    ["--output", "a", "tabs"],
    ["tabs", "--output=a"],
    ["tabs", "--file=a"],
    ["tabs", "new", "--browser", "personal"],
    ["tabs", "close", "--group", "all"],
    ["tabs", "new", "file:///etc/hosts"],
    ["tabs", "new", "--json", '{"url":"file:///etc/hosts"}'],
    ["navigate", "--url=view-source:file:///etc/hosts"],
    ["navigate", "data:text/html,test"],
    ["navigate", "javascript:void(0)"],
    ["navigate", "--json", '{"url":"file:///etc/hosts"}'],
    ["navigate", "https://example.com", "--", "extra"],
    ["--json", '{"file":"test"}', "tabs"],
    ["click", "e1", "--tab", "12", "--output", "a"],
    ["snapshot", "--tab=1", "--json", '{"path":"a"}'],
    ["snapshot", "--json", '{"tab":1,"__proto__":{}}'],
    ["fill", "--tab", "1", "--fields", '[{"ref":"e1","value":"x","files":["a"]}]'],
    ["fill", "--json", '{"tab":1,"ref":"e1","value":{"tool":"upload"}}'],
    ["fill", "--json", '{"tab":1,"ref":"e1","value":"x","code":"browse.upload({})"}'],
    ["tabs", "--json", "[]"],
    ["tabs", "--json", "{"],
    ["snapshot", "--tab", "--file"],
    ["snapshot", "--tab", "1", "--tab=2"],
    ["click", "--tab=1", "--x=10"],
    ["click", "e5", "--tab=1", "--json", '{"clickCount":"2"}'],
    ["fill", "e5", "hello", "--tab=1", "--checked"],
    ["wait_for", "--tab=1", "--ms=999999999"],
    ["tabs", null],
    ["tabs\0"],
    ["tabs", "a".repeat(65536)],
    ["constructor"],
    ["toString"],
    ["tabs", "--constructor=x"],
    null,
    "tabs",
  ])
    NodeAssert.equal(browseRequest(args), undefined, JSON.stringify(args));
});
