import { describe, it, expect } from "vitest";
import { hasUnclearKey, parameterNames, readApiBody } from "../api-body.js";

const FORM = "application/x-www-form-urlencoded";
const read = (
  body: string | Buffer,
  contentType: string | undefined,
  query: readonly string[] = [],
) => readApiBody(Buffer.from(body as string), contentType, query);

describe("readApiBody", () => {
  it("reads the fields of a JSON object", () => {
    expect(read('{"charge":"ch_1","money":{"value":5}}', "application/json")).toEqual({
      fields: ["charge", "money"],
      arguments: { charge: "ch_1", money: { value: 5 } },
    });
  });

  it("reads the fields of a form", () => {
    expect(read("charge=ch_1&amount=500&reason=a+b%26c", FORM)).toEqual({
      fields: ["charge", "amount", "reason"],
      arguments: { charge: "ch_1", amount: "500", reason: "a b&c" },
    });
  });

  it.each(["application/json; charset=utf-8", 'Application/JSON; charset="UTF-8"', "application/vnd.api+json"])(
    "accepts %s",
    (contentType) => {
      expect(read('{"amount":5}', contentType).arguments).toEqual({ amount: 5 });
    },
  );

  it("accepts several form fields that share a parent", () => {
    const { arguments: args } = read("items[0][id]=a&items[1][id]=b&amount=5", FORM);
    expect(args).toMatchObject({ amount: "5" });
  });

  it("keeps a field called __proto__ as data", () => {
    const { arguments: args } = read("__proto__=x&amount=5", FORM);
    expect(Object.hasOwn(args ?? {}, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>)["amount"]).toBeUndefined();
  });

  // Every body below has one amount for Shotoku and possibly another for the
  // API. Passing no arguments leaves the amount unknown, so a limit holds it.
  it.each([
    ["a repeated key", "amount=5&amount=1000"],
    ["a repeated key, encoded once", "amount=5&amoun%74=1000"],
    ["a key repeated as an array", "amount=5&amount[]=1000"],
    ["a key repeated as an object", "amount=5&amount[value]=1000"],
    ["a key repeated in another case", "amount=5&Amount=1000"],
    ["a key PHP renames to the first", "amount_eur=5&amount.eur=1000"],
    ["a key PHP renames to the first, with a bracket", "amount_eur=5&amount[eur=1000"],
    ["a key PHP cuts at a NUL", "amount=5&amount%00x=1000"],
    ["a key with a stray space", "amount=5& amount=1000"],
    ["a semicolon, a separator for older servers", "amount=5&note=x;amount=1000"],
    ["JSON sent as a form", '{"x":"&amount=5&","amount":1000}'],
    ["an escape that is not valid", "amount=5&%u0061mount=1000"],
    ["text that is not a form", "please refund everything"],
  ])("passes no arguments for a form with %s", (_label, body) => {
    expect(read(body, FORM).arguments).toBeUndefined();
  });

  it("does not drop a leading question mark: the API would not see that amount", () => {
    expect(read("?amount=5&charge=ch_1", FORM).arguments).toEqual({
      "?amount": "5",
      charge: "ch_1",
    });
  });

  it.each([
    ["a repeated key", '{"amount":5,"amount":1000}'],
    ["a repeated key, escaped once", '{"amount":5,"\\u0061mount":1000}'],
    ["a repeated key in another case", '{"amount":5,"Amount":1000}'],
    ["a repeated key in another case, beyond ASCII", '{"cost":5,"co\u017ft":1000}'],
    ["a repeated key inside an object", '{"money":{"value":5,"value":1000}}'],
    ["a key with a NUL", '{"amount":5,"amount\\u0000":1000}'],
    ["a key with half a surrogate pair", '{"amount":5,"amount\\ud800":1000}'],
    ["a comment", '{"amount":5/*,"amount":1000*/}'],
    ["a byte order mark", '\ufeff{"amount":5}'],
    ["an array", '[{"amount":5}]'],
    ["a bare value", "5"],
    ["nothing readable", '{"amount":'],
  ])("passes no arguments for JSON with %s", (_label, body) => {
    expect(read(body, "application/json").arguments).toBeUndefined();
  });

  it.each([
    ["no content type", undefined],
    ["plain text", "text/plain"],
    ["multipart", "multipart/form-data; boundary=x"],
    ["another charset", "application/json; charset=utf-7"],
    ["another charset for a form", `${FORM}; charset=ibm037`],
    ["two content types", "application/json, text/plain"],
  ])("does not read a body with %s", (_label, contentType) => {
    expect(read('{"amount":5}', contentType)).toEqual({ fields: [] });
  });

  it("does not read bytes that are not UTF-8", () => {
    const body = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(read(body, "application/json")).toEqual({ fields: [] });
  });

  it.each([
    ["the same name", "amount"],
    ["the same name in another case", "AMOUNT"],
    ["the same parent", "amount[value]"],
  ])("passes no arguments when the query has %s as the body", (_label, name) => {
    expect(read('{"amount":5}', "application/json", [name]).arguments).toBeUndefined();
    expect(read("amount=5", FORM, [name]).arguments).toBeUndefined();
    expect(read("amount=5", FORM, ["expand"]).arguments).toEqual({ amount: "5" });
  });

  it("records names, never a value, for a body it could not use", () => {
    expect(read("amount=5&amount=1000", FORM).fields).toEqual(["amount", "amount"]);
    expect(read('{"card":"4242"}', FORM).fields).toEqual([]);
    expect(read("a secret note", FORM).fields).toEqual([]);
  });

  it("stays fast on a large body", () => {
    const started = performance.now();
    read("a[=&".repeat(250_000), FORM);
    read(`{"a":"${"\\\\".repeat(400_000)}"}`, "application/json");
    read(`${'{"a":'.repeat(150_000)}1${"}".repeat(150_000)}`, "application/json");
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("hasUnclearKey", () => {
  it("does not mistake values, or the same key in two objects, for a repeat", () => {
    expect(hasUnclearKey('{"a":"a","b":["a","a"],"c":{"a":1},"d":[{"a":1},{"a":2}]}')).toBe(false);
    expect(hasUnclearKey('{"a":"\\"a\\":","b":"\\\\"}')).toBe(false);
    expect(hasUnclearKey('{ "a" : 1 , "a" : 2 }')).toBe(true);
    expect(hasUnclearKey('[{"b":{"a":1,"c":[],"a":2}}]')).toBe(true);
  });
});

describe("parameterNames", () => {
  it("returns the names of a query, decoded, without values", () => {
    expect(parameterNames("?limit=3&expand%5B%5D=x&pretty&&a=1;b=2")).toEqual([
      "limit",
      "expand[]",
      "pretty",
      "a",
      "b",
    ]);
    expect(parameterNames("")).toEqual([]);
    expect(parameterNames("?")).toEqual([]);
  });
});
