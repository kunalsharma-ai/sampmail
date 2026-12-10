import { test } from "node:test";
import assert from "node:assert/strict";
import { contactsFromCsv, parseCsv } from "../../src/campaigns/lists.js";

test("CSV: quotes, doubled quotes, line breaks inside quotes, ; and tab separators", () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\n"multi\nline",x,y\n'), [["a", "b, c", 'say "hi"'], ["multi\nline", "x", "y"]]);
  assert.deepEqual(parseCsv("email;name\nx@y.example;X\n"), [["email", "name"], ["x@y.example", "X"]]);
  assert.deepEqual(parseCsv("email\tname\nx@y.example\tX"), [["email", "name"], ["x@y.example", "X"]]);
});

test("contacts: header detection, files without a header, first + last name, invalid rows", () => {
  const a = contactsFromCsv("Name,E-mail\nAnita,anita@x.example\nBad,nope\n");
  const basic = (r: ReturnType<typeof contactsFromCsv>) => r.contacts.map((c) => ({ email: c.email, name: c.name }));
  assert.deepEqual(basic(a), [{ email: "anita@x.example", name: "Anita" }]); assert.deepEqual(a.invalid, [{ line: 3, value: "nope" }]);
  assert.deepEqual(basic(contactsFromCsv("ravi@x.example,Ravi\nmeera@x.example\n")), [{ email: "ravi@x.example", name: "Ravi" }, { email: "meera@x.example", name: "" }]);
  assert.deepEqual(basic(contactsFromCsv("email,first name,surname\nA@X.example,Anita,Rao\n")), [{ email: "a@x.example", name: "Anita Rao" }]);
  assert.throws(() => contactsFromCsv("name,phone\nA,1\n"), /email column/);
});

test("contacts: other columns become fields, a timezone column sets the time zone", () => {
  const r = contactsFromCsv("Email,Name,Country,Plan Type,Time zone,2nd City\na@x.example,A,India,Pro,Asia/Kolkata,Pune\nb@x.example,B,,Free,,\n");
  assert.deepEqual(r.contacts, [
    { email: "a@x.example", name: "A", attributes: { country: "India", plan_type: "Pro", f_2nd_city: "Pune" }, timezone: "Asia/Kolkata" },
    { email: "b@x.example", name: "B", attributes: { plan_type: "Free" }, timezone: null },
  ]);
});
