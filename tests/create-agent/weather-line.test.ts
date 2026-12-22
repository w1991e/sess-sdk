// The starter's weather line, as the founder signed it (L-592): "18 °C, dry, wind 3 m/s". Reached
// through the template's own weatherFor with a fixed MET forecast; no SDK build is needed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { ROOT, scratch } from './helpers.js';

const step = (hour: number, temp: number, wind: number, rain = 0) => ({
  time: `2026-10-17T${String(hour).padStart(2, '0')}:00:00Z`,
  data: {
    instant: { details: { air_temperature: temp, wind_speed: wind } },
    next_1_hours: { details: { precipitation_amount: rain } },
  },
});

afterEach(() => vi.unstubAllGlobals());

describe('the starter weather line', () => {
  it('joins with commas: "18 °C, dry, wind 3 m/s"; the range form stays "12–18 °C"', async () => {
    const weather = await import(join(ROOT, 'create-agent', 'template', 'weather.mjs'));
    weather.DEFAULTS.cacheFile = join(scratch('weather-line-'), '.weather-cache.json');
    const timeseries = [
      step(9, 18, 3),
      step(10, 18, 2.6),
      step(11, 18, 1),
      step(12, 12, 3),
      step(14, 18, 2),
      step(17, 15, 4, 1),
      step(18, 15, 4, 1),
    ];
    vi.stubGlobal('fetch', async () => Response.json({ properties: { timeseries } }));
    const { slots } = await weather.weatherFor(
      { lat: 59.9139, lon: 10.7522, country: 'NO', date: '2026-10-17', zone: 'UTC' },
      'https://example.com/c',
    );
    expect(slots.map((s: { line: string }) => s.line)).toEqual([
      '18 °C, dry, wind 3 m/s',
      '12–18 °C, dry, wind 3 m/s',
      '15 °C, rain 2.0 mm, wind 4 m/s',
    ]);
  });
});
