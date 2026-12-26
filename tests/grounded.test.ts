/** Helper-made contact and identity values are typed only when the run was given them. */

import { expect, test } from "vitest";
import { groundedValues } from "../src/policies/grounded.ts";

const input = {
  goal: "Sign up Emma Lopez for the newsletter, arriving March 5 2026, phone 090-1234-5678",
  fields: [
    { label: "Sign Up for Our Newsletter:" },
    { label: "First Name" },
    { label: "Phone Number" },
    { label: "Street Address" },
    { label: "Arrival date" },
    { label: "Comment" },
    { label: "Contact", role: "textbox", currentValue: "shown@shop.test" },
  ],
  pageSnippet: "Signed in. Ship to 12 Elm Street",
  existingValues: [{ label: "email", value: "emma.lopez@gmail.com" }],
};

test("drops an email or identity value that nothing contains", () => {
  const made = {
    "Sign Up for Our Newsletter:": "example@example.com",
    "First Name": "John",
    "Phone Number": "555-0100",
    "Street Address": "123 Main St",
  };
  expect(groundedValues(made, input)).toEqual({});
});

test("keeps values from the goal, the page, the host values and the field itself", () => {
  const given = {
    "Sign Up for Our Newsletter:": "emma.lopez@gmail.com",
    "First Name": "Emma",
    "Phone Number": "09012345678",
    "Street Address": "12 Elm Street",
    Contact: "shown@shop.test",
  };
  expect(groundedValues(given, input)).toEqual(given);
});

test("leaves other values alone, such as a reformatted date or a written comment", () => {
  const other = { "Arrival date": "05/03/2026", Comment: "Please subscribe me." };
  expect(groundedValues(other, input)).toEqual(other);
});
