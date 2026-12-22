import { test, expect } from "@playwright/test";
import { aggregateSamples, formatByteRate, formatMbps } from "../src/metrics";

test("traffic rates use decimal megabits per second", () => {
  expect(formatByteRate(1_000_000)).toBe("8,00 Мбит/с");
  expect(formatByteRate(125_000)).toBe("1,00 Мбит/с");
  expect(formatMbps(undefined)).toBe("—");
  expect(formatMbps(0)).toBe("0,00 Мбит/с");
});

test("one-second sampling does not multiply connections or traffic rates", () => {
  const points = aggregateSamples(
    Array.from({ length: 5 }, (_, i) => ({
      ts: 100 + i,
      node_id: "one",
      online: true,
      active: 3,
      bytes_in: 1000 + i * 100,
      bytes_out: 2000 + i * 50,
    })),
  );
  expect(points).toHaveLength(1);
  expect(points[0]).toMatchObject({ active: 3, incoming: 100, outgoing: 50 });
});
test("offline gaps and counter resets do not invent traffic", () => {
  const points = aggregateSamples([
    {
      ts: 100,
      node_id: "one",
      online: true,
      active: 3,
      bytes_in: 1000,
      bytes_out: 2000,
    },
    { ts: 105, node_id: "one", online: false },
    {
      ts: 110,
      node_id: "one",
      online: true,
      active: 2,
      bytes_in: 1100,
      bytes_out: 2100,
    },
    {
      ts: 115,
      node_id: "one",
      online: true,
      active: 1,
      bytes_in: 5,
      bytes_out: 5,
    },
  ]);
  expect(points[1]).toMatchObject({ active: 0, incoming: 0, outgoing: 0 });
  expect(points[2]).toMatchObject({ active: 2, incoming: 10, outgoing: 10 });
  expect(points[3]).toMatchObject({ active: 1, incoming: 0, outgoing: 0 });
});
