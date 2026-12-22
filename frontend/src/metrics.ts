import type { Sample } from "./types";
export function formatMbps(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.001) return "<0,001 Мбит/с";
  return Math.max(0, value).toLocaleString("ru", { minimumFractionDigits: 2, maximumFractionDigits: 3 }) + " Мбит/с";
}
export const formatByteRate = (bytes: number) => formatMbps(bytes * 8 / 1_000_000);
type Point = { ts: number; incoming: number; outgoing: number; active: number };

export function aggregateSamples(samples: Sample[]): Point[] {
  const step = Math.max(
    5,
    Math.ceil(((samples.at(-1)?.ts || 0) - (samples[0]?.ts || 0)) / 250),
  );
  const buckets = new Map<number, Map<string, Point>>();
  const previous = new Map<string, Sample>();
  for (const sample of samples) {
    const ts = Math.floor(sample.ts / step) * step;
    const nodes = buckets.get(ts) || new Map<string, Point>();
    const p = previous.get(sample.node_id);
    const point: Point = {
      ts,
      incoming: 0,
      outgoing: 0,
      active: sample.online ? sample.active || 0 : 0,
    };
    if (sample.online && p && sample.ts > p.ts) {
      point.incoming =
        Math.max(0, (sample.bytes_in || 0) - (p.bytes_in || 0)) /
        (sample.ts - p.ts);
      point.outgoing =
        Math.max(0, (sample.bytes_out || 0) - (p.bytes_out || 0)) /
        (sample.ts - p.ts);
    }
    // Keep the latest observation per node in a bucket, so a one-second poll
    // doesn't multiply active connections or rates by the number of samples.
    nodes.set(sample.node_id, point);
    buckets.set(ts, nodes);
    if (sample.online) previous.set(sample.node_id, sample);
  }
  return [...buckets.entries()].map(([ts, nodes]) =>
    [...nodes.values()].reduce(
      (sum, p) => ({
        ts,
        incoming: sum.incoming + p.incoming,
        outgoing: sum.outgoing + p.outgoing,
        active: sum.active + p.active,
      }),
      { ts, incoming: 0, outgoing: 0, active: 0 },
    ),
  );
}
