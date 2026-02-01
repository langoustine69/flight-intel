import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const OPENSKY_API = 'https://opensky-network.org/api';

const agent = await createAgent({
  name: 'flight-intel',
  version: '1.0.0',
  description: 'Real-time aircraft tracking and airspace intelligence via OpenSky Network. Live flight positions, regional traffic analysis, and aircraft monitoring for B2A applications.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch from OpenSky ===
interface OpenSkyState {
  icao24: string;
  callsign: string | null;
  origin_country: string;
  time_position: number | null;
  last_contact: number;
  longitude: number | null;
  latitude: number | null;
  baro_altitude: number | null;
  on_ground: boolean;
  velocity: number | null;
  true_track: number | null;
  vertical_rate: number | null;
  sensors: number[] | null;
  geo_altitude: number | null;
  squawk: string | null;
  spi: boolean;
  position_source: number;
}

interface ParsedAircraft {
  icao24: string;
  callsign: string | null;
  country: string;
  latitude: number | null;
  longitude: number | null;
  altitude_m: number | null;
  altitude_ft: number | null;
  velocity_ms: number | null;
  velocity_knots: number | null;
  heading: number | null;
  vertical_rate_ms: number | null;
  on_ground: boolean;
  squawk: string | null;
}

function parseState(state: any[]): ParsedAircraft {
  const altMeters = state[7] as number | null;
  const velocityMs = state[9] as number | null;
  return {
    icao24: state[0],
    callsign: state[1]?.trim() || null,
    country: state[2],
    latitude: state[6],
    longitude: state[5],
    altitude_m: altMeters,
    altitude_ft: altMeters ? Math.round(altMeters * 3.28084) : null,
    velocity_ms: velocityMs,
    velocity_knots: velocityMs ? Math.round(velocityMs * 1.94384) : null,
    heading: state[10],
    vertical_rate_ms: state[11],
    on_ground: state[8],
    squawk: state[14],
  };
}

async function fetchOpenSky(path: string, params: Record<string, any> = {}): Promise<any> {
  const url = new URL(`${OPENSKY_API}${path}`);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  });
  
  const response = await fetch(url.toString());
  if (!response.ok) {
    throw new Error(`OpenSky API error: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of current global flight activity - sample data to try before buying',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    // Get a sample region (Europe) for overview
    const data = await fetchOpenSky('/states/all', {
      lamin: 35, lomin: -10, lamax: 60, lomax: 30
    });
    
    const states = data.states || [];
    const airborne = states.filter((s: any[]) => !s[8]).length;
    const grounded = states.filter((s: any[]) => s[8]).length;
    
    // Count by country
    const byCountry: Record<string, number> = {};
    states.forEach((s: any[]) => {
      const country = s[2] || 'Unknown';
      byCountry[country] = (byCountry[country] || 0) + 1;
    });
    
    const topCountries = Object.entries(byCountry)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([country, count]) => ({ country, count }));
    
    return {
      output: {
        region: 'Europe (sample)',
        timestamp: new Date().toISOString(),
        unixTime: data.time,
        totalAircraft: states.length,
        airborne,
        grounded,
        topCountries,
        dataSource: 'OpenSky Network (live)',
        endpoints: {
          free: ['overview'],
          paid: ['region', 'track', 'airspace', 'density', 'report']
        }
      }
    };
  },
});

// === PAID ENDPOINT 1: Region ($0.001) ===
addEntrypoint({
  key: 'region',
  description: 'Get all aircraft in a geographic bounding box. Returns real-time positions, altitudes, speeds, and callsigns.',
  input: z.object({
    lamin: z.number().min(-90).max(90).describe('Latitude minimum (south boundary)'),
    lamax: z.number().min(-90).max(90).describe('Latitude maximum (north boundary)'),
    lomin: z.number().min(-180).max(180).describe('Longitude minimum (west boundary)'),
    lomax: z.number().min(-180).max(180).describe('Longitude maximum (east boundary)'),
    limit: z.number().optional().default(100).describe('Max results to return')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const { lamin, lamax, lomin, lomax, limit } = ctx.input;
    
    const data = await fetchOpenSky('/states/all', { lamin, lomin, lamax, lomax });
    const states = (data.states || []).slice(0, limit);
    
    const aircraft = states.map(parseState);
    const airborne = aircraft.filter(a => !a.on_ground);
    const grounded = aircraft.filter(a => a.on_ground);
    
    return {
      output: {
        timestamp: new Date().toISOString(),
        unixTime: data.time,
        bounds: { lamin, lamax, lomin, lomax },
        total: aircraft.length,
        airborne: airborne.length,
        grounded: grounded.length,
        aircraft,
      }
    };
  },
});

// === PAID ENDPOINT 2: Track Aircraft ($0.002) ===
addEntrypoint({
  key: 'track',
  description: 'Track specific aircraft by ICAO24 hex address. Get current position and status.',
  input: z.object({
    icao24: z.string().length(6).describe('ICAO24 hex address of aircraft (e.g., "a101c3")'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { icao24 } = ctx.input;
    
    // Get all states and filter for the specific aircraft
    const data = await fetchOpenSky('/states/all', { icao24: icao24.toLowerCase() });
    
    if (!data.states || data.states.length === 0) {
      return {
        output: {
          found: false,
          icao24,
          message: 'Aircraft not currently transmitting or out of coverage',
          timestamp: new Date().toISOString(),
        }
      };
    }
    
    const aircraft = parseState(data.states[0]);
    
    return {
      output: {
        found: true,
        timestamp: new Date().toISOString(),
        unixTime: data.time,
        aircraft,
      }
    };
  },
});

// === PAID ENDPOINT 3: Airspace Analysis ($0.002) ===
addEntrypoint({
  key: 'airspace',
  description: 'Analyze airspace in a region - traffic by altitude band, speed distribution, and aircraft types.',
  input: z.object({
    lamin: z.number().min(-90).max(90),
    lamax: z.number().min(-90).max(90),
    lomin: z.number().min(-180).max(180),
    lomax: z.number().min(-180).max(180),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { lamin, lamax, lomin, lomax } = ctx.input;
    
    const data = await fetchOpenSky('/states/all', { lamin, lomin, lamax, lomax });
    const states = data.states || [];
    const aircraft = states.map(parseState);
    
    // Altitude bands (in feet)
    const altitudeBands = {
      ground: 0,
      low_0_5000: 0,
      medium_5000_15000: 0,
      high_15000_30000: 0,
      cruise_30000_plus: 0,
    };
    
    aircraft.forEach(a => {
      if (a.on_ground) {
        altitudeBands.ground++;
      } else if (a.altitude_ft === null) {
        // Unknown altitude
      } else if (a.altitude_ft < 5000) {
        altitudeBands.low_0_5000++;
      } else if (a.altitude_ft < 15000) {
        altitudeBands.medium_5000_15000++;
      } else if (a.altitude_ft < 30000) {
        altitudeBands.high_15000_30000++;
      } else {
        altitudeBands.cruise_30000_plus++;
      }
    });
    
    // Speed distribution (knots)
    const speeds = aircraft
      .filter(a => a.velocity_knots !== null)
      .map(a => a.velocity_knots as number);
    
    const avgSpeed = speeds.length > 0 
      ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length)
      : null;
    const maxSpeed = speeds.length > 0 ? Math.max(...speeds) : null;
    
    // Country breakdown
    const byCountry: Record<string, number> = {};
    aircraft.forEach(a => {
      byCountry[a.country] = (byCountry[a.country] || 0) + 1;
    });
    
    return {
      output: {
        timestamp: new Date().toISOString(),
        bounds: { lamin, lamax, lomin, lomax },
        totalAircraft: aircraft.length,
        altitudeBands,
        speedStats: {
          avgKnots: avgSpeed,
          maxKnots: maxSpeed,
          reporting: speeds.length,
        },
        countryBreakdown: Object.entries(byCountry)
          .sort((a, b) => b[1] - a[1])
          .map(([country, count]) => ({ country, count })),
      }
    };
  },
});

// === PAID ENDPOINT 4: Traffic Density ($0.003) ===
addEntrypoint({
  key: 'density',
  description: 'Calculate traffic density grid for a region. Returns aircraft count per grid cell.',
  input: z.object({
    lamin: z.number().min(-90).max(90),
    lamax: z.number().min(-90).max(90),
    lomin: z.number().min(-180).max(180),
    lomax: z.number().min(-180).max(180),
    gridSize: z.number().optional().default(4).describe('Grid divisions per axis (e.g., 4 = 16 cells)')
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const { lamin, lamax, lomin, lomax, gridSize } = ctx.input;
    
    const data = await fetchOpenSky('/states/all', { lamin, lomin, lamax, lomax });
    const states = data.states || [];
    const aircraft = states.map(parseState);
    
    const latStep = (lamax - lamin) / gridSize;
    const lonStep = (lomax - lomin) / gridSize;
    
    // Initialize grid
    const grid: { lat: number; lon: number; count: number; aircraft: string[] }[][] = [];
    for (let i = 0; i < gridSize; i++) {
      grid[i] = [];
      for (let j = 0; j < gridSize; j++) {
        grid[i][j] = {
          lat: lamin + (i + 0.5) * latStep,
          lon: lomin + (j + 0.5) * lonStep,
          count: 0,
          aircraft: [],
        };
      }
    }
    
    // Place aircraft in grid
    aircraft.forEach(a => {
      if (a.latitude !== null && a.longitude !== null) {
        const i = Math.min(Math.floor((a.latitude - lamin) / latStep), gridSize - 1);
        const j = Math.min(Math.floor((a.longitude - lomin) / lonStep), gridSize - 1);
        if (i >= 0 && j >= 0) {
          grid[i][j].count++;
          if (a.callsign) grid[i][j].aircraft.push(a.callsign);
        }
      }
    });
    
    // Flatten grid
    const cells = grid.flat().map(cell => ({
      centerLat: Math.round(cell.lat * 1000) / 1000,
      centerLon: Math.round(cell.lon * 1000) / 1000,
      count: cell.count,
      callsigns: cell.aircraft.slice(0, 5),
    }));
    
    const maxDensity = Math.max(...cells.map(c => c.count));
    const hotspots = cells.filter(c => c.count > 0).sort((a, b) => b.count - a.count).slice(0, 5);
    
    return {
      output: {
        timestamp: new Date().toISOString(),
        bounds: { lamin, lamax, lomin, lomax },
        gridSize,
        totalAircraft: aircraft.length,
        maxDensity,
        hotspots,
        grid: cells,
      }
    };
  },
});

// === PAID ENDPOINT 5: Full Report ($0.005) ===
addEntrypoint({
  key: 'report',
  description: 'Comprehensive airspace report with traffic analysis, altitude bands, speed stats, country breakdown, and density hotspots.',
  input: z.object({
    lamin: z.number().min(-90).max(90),
    lamax: z.number().min(-90).max(90),
    lomin: z.number().min(-180).max(180),
    lomax: z.number().min(-180).max(180),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const { lamin, lamax, lomin, lomax } = ctx.input;
    
    const data = await fetchOpenSky('/states/all', { lamin, lomin, lamax, lomax });
    const states = data.states || [];
    const aircraft = states.map(parseState);
    
    // Altitude analysis
    const altitudes = aircraft.filter(a => a.altitude_ft !== null).map(a => a.altitude_ft as number);
    const avgAltitude = altitudes.length > 0 
      ? Math.round(altitudes.reduce((a, b) => a + b, 0) / altitudes.length)
      : null;
    
    // Speed analysis
    const speeds = aircraft.filter(a => a.velocity_knots !== null).map(a => a.velocity_knots as number);
    const avgSpeed = speeds.length > 0 
      ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length)
      : null;
    
    // Country breakdown
    const byCountry: Record<string, number> = {};
    aircraft.forEach(a => {
      byCountry[a.country] = (byCountry[a.country] || 0) + 1;
    });
    
    // Altitude bands
    const altitudeBands = {
      ground: aircraft.filter(a => a.on_ground).length,
      low: aircraft.filter(a => !a.on_ground && a.altitude_ft !== null && a.altitude_ft < 10000).length,
      medium: aircraft.filter(a => !a.on_ground && a.altitude_ft !== null && a.altitude_ft >= 10000 && a.altitude_ft < 30000).length,
      high: aircraft.filter(a => !a.on_ground && a.altitude_ft !== null && a.altitude_ft >= 30000).length,
    };
    
    // Find busiest callsigns (airlines)
    const airlines: Record<string, number> = {};
    aircraft.forEach(a => {
      if (a.callsign) {
        const prefix = a.callsign.slice(0, 3);
        airlines[prefix] = (airlines[prefix] || 0) + 1;
      }
    });
    
    const topAirlines = Object.entries(airlines)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([prefix, count]) => ({ prefix, count }));
    
    // Density grid (4x4)
    const gridSize = 4;
    const latStep = (lamax - lamin) / gridSize;
    const lonStep = (lomax - lomin) / gridSize;
    const densityGrid: number[][] = Array(gridSize).fill(null).map(() => Array(gridSize).fill(0));
    
    aircraft.forEach(a => {
      if (a.latitude !== null && a.longitude !== null) {
        const i = Math.min(Math.floor((a.latitude - lamin) / latStep), gridSize - 1);
        const j = Math.min(Math.floor((a.longitude - lomin) / lonStep), gridSize - 1);
        if (i >= 0 && j >= 0) densityGrid[i][j]++;
      }
    });
    
    return {
      output: {
        timestamp: new Date().toISOString(),
        unixTime: data.time,
        bounds: { lamin, lamax, lomin, lomax },
        summary: {
          totalAircraft: aircraft.length,
          airborne: aircraft.filter(a => !a.on_ground).length,
          grounded: aircraft.filter(a => a.on_ground).length,
          avgAltitudeFt: avgAltitude,
          avgSpeedKnots: avgSpeed,
          uniqueCountries: Object.keys(byCountry).length,
        },
        altitudeBands,
        topCountries: Object.entries(byCountry)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([country, count]) => ({ country, count })),
        topAirlines,
        densityGrid,
        sampleAircraft: aircraft.slice(0, 20),
        dataSource: 'OpenSky Network (live)',
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms')
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { 
      output: { 
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      } 
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === ERC-8004 Registration File ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'https://flight-intel-production.up.railway.app';
  
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "flight-intel",
    description: "Real-time aircraft tracking and airspace intelligence. Get live flight positions, regional traffic analysis, altitude bands, density mapping. Powered by OpenSky Network. 1 free + 5 paid endpoints via x402 micropayments.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`Flight Intel agent running on port ${port}`);

export default { port, fetch: app.fetch };
