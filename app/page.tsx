"use client";

import { useEffect, useMemo, useRef, useState } from "react";

type Location = { lat: number; lon: number };

type UvData = {
  timezone: string;
  hourlyTimes: string[];
  hourlyUv: number[];
  sunrise: string;
  sunset: string;
};

function useLocalStorage<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }, [key, value]);
  return [value, setValue] as const;
}

async function fetchUv(loc: Location): Promise<UvData> {
  const base = "https://api.open-meteo.com/v1/forecast";
  const params = new URLSearchParams({
    latitude: String(loc.lat),
    longitude: String(loc.lon),
    hourly: "uv_index",
    daily: "sunrise,sunset",
    timezone: "auto"
  });
  const res = await fetch(`${base}?${params.toString()}`);
  if (!res.ok) throw new Error("Failed to fetch UV data");
  const j = await res.json();
  const hourlyTimes: string[] = j.hourly.time ?? [];
  const hourlyUv: number[] = j.hourly.uv_index ?? [];
  const sunrise = j.daily.sunrise?.[0] ?? "";
  const sunset = j.daily.sunset?.[0] ?? "";
  return { timezone: j.timezone, hourlyTimes, hourlyUv, sunrise, sunset };
}

function formatTimeLocal(iso: string) {
  if (!iso) return "-";
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function getCurrentUvNow(times: string[], values: number[]): number {
  if (!times.length) return 0;
  const now = Date.now();
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const t = new Date(times[i]).getTime();
    const diff = Math.abs(t - now);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return Number(values[bestIdx] ?? 0) || 0;
}

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

export default function Page() {
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [loc, setLoc] = useLocalStorage<Location | null>("loc", null);
  const [uv, setUv] = useState<UvData | null>(null);
  const [loading, setLoading] = useState(false);

  // Inputs
  const [bodyExposurePct, setBodyExposurePct] = useLocalStorage<number>("bodyExposurePct", 25);
  const [spf, setSpf] = useLocalStorage<number>("spf", 15);
  const [clothingFactor, setClothingFactor] = useLocalStorage<number>("clothingFactor", 0.8);
  const [dailyGoal, setDailyGoal] = useLocalStorage<number>("dailyGoal", 1000);

  // Session
  const [sessionActive, setSessionActive] = useState(false);
  const [sessionStart, setSessionStart] = useState<number | null>(null);
  const [sessionAccumulatedMs, setSessionAccumulatedMs] = useLocalStorage<number>("sessionMs", 0);
  const tickRef = useRef<number | null>(null);

  // Derived
  const nowUv = useMemo(() => (uv ? getCurrentUvNow(uv.hourlyTimes, uv.hourlyUv) : 0), [uv]);

  // Vitamin D estimation (very simplified): IU/min ? k * UV * exposure * sunscreenFactor * clothing
  // k chosen to give reasonable ranges; this is not medical advice.
  function estimateIUPerMinute(currentUv: number) {
    const exposure = clamp(bodyExposurePct / 100, 0, 1);
    const sunscreenFactor = spf > 1 ? 1 / Math.log2(spf + 1) : 1; // diminishing effect model
    const k = 40; // tuning constant
    return Math.max(0, k * currentUv * exposure * sunscreenFactor * clothingFactor);
  }

  const iuPerMin = estimateIUPerMinute(nowUv);

  const currentSessionMinutes = (() => {
    const runningMs = sessionActive && sessionStart ? Date.now() - sessionStart : 0;
    return (sessionAccumulatedMs + runningMs) / 60000;
  })();

  const currentSessionIU = iuPerMin * currentSessionMinutes;

  const [dailyTotalIU, setDailyTotalIU] = useLocalStorage<number>("dailyTotalIU", 0);
  const [lastTotalReset, setLastTotalReset] = useLocalStorage<string>("lastTotalReset", "");

  // reset daily total at local midnight
  useEffect(() => {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const ms = midnight.getTime() - now.getTime();
    const id = window.setTimeout(() => {
      setDailyTotalIU(0);
      setLastTotalReset(new Date().toISOString());
    }, ms);
    return () => window.clearTimeout(id);
  }, [setDailyTotalIU, setLastTotalReset]);

  // session ticker
  useEffect(() => {
    if (!sessionActive) {
      if (tickRef.current) {
        window.clearInterval(tickRef.current);
        tickRef.current = null;
      }
      return;
    }
    tickRef.current = window.setInterval(() => {
      // trigger re-render
      setSessionStart((s) => (s ? s : Date.now()));
    }, 1000) as unknown as number;
    return () => {
      if (tickRef.current) window.clearInterval(tickRef.current);
    };
  }, [sessionActive]);

  function startSession() {
    if (!sessionActive) {
      setSessionStart(Date.now());
      setSessionActive(true);
    }
  }

  function stopSession(commit: boolean) {
    if (!sessionActive || !sessionStart) return;
    const elapsed = Date.now() - sessionStart;
    const minutes = (sessionAccumulatedMs + elapsed) / 60000;
    const iu = iuPerMin * minutes;
    if (commit) setDailyTotalIU((t) => t + iu);
    setSessionAccumulatedMs(0);
    setSessionStart(null);
    setSessionActive(false);
  }

  function pauseSession() {
    if (!sessionActive || !sessionStart) return;
    const elapsed = Date.now() - sessionStart;
    setSessionAccumulatedMs((ms) => ms + elapsed);
    setSessionStart(null);
    setSessionActive(false);
  }

  function resumeSession() {
    if (!sessionActive) {
      setSessionStart(Date.now());
      setSessionActive(true);
    }
  }

  // geolocation
  function requestLocation() {
    setPermissionError(null);
    if (!("geolocation" in navigator)) {
      setPermissionError("Geolocation not available");
      return;
    }
    setLoading(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        const l = { lat: Number(latitude.toFixed(4)), lon: Number(longitude.toFixed(4)) };
        setLoc(l);
        setLoading(false);
      },
      (err) => {
        setPermissionError(err.message || "Location error");
        setLoading(false);
      },
      { enableHighAccuracy: false, maximumAge: 300000, timeout: 10000 }
    );
  }

  useEffect(() => {
    if (loc) {
      (async () => {
        try {
          setLoading(true);
          const data = await fetchUv(loc);
          setUv(data);
        } catch (e) {
          console.error(e);
        } finally {
          setLoading(false);
        }
      })();
    }
  }, [loc]);

  useEffect(() => {
    // initial attempt
    if (!loc) requestLocation();
    // refresh UV hourly
    const id = window.setInterval(() => {
      if (loc) fetchUv(loc).then(setUv).catch(() => {});
    }, 30 * 60 * 1000);
    return () => window.clearInterval(id);
  }, []);

  const goalProgress = clamp((dailyTotalIU + (sessionActive ? currentSessionIU : 0)) / Math.max(1, dailyGoal), 0, 1);

  const hourlyList = useMemo(() => {
    if (!uv) return [] as { time: string; value: number }[];
    return uv.hourlyTimes.map((t, i) => ({ time: t, value: uv.hourlyUv[i] ?? 0 })).slice(0, 24);
  }, [uv]);

  return (
    <main className="grid" style={{ gap: 12 }}>
      <div className="header" style={{ gridColumn: "span 12" }}>
        <div className="title">UV & D3 Tracker</div>
        <div className="row">
          <button className="button secondary" onClick={requestLocation} disabled={loading}>
            {loading ? "Locating..." : "Update Location"}
          </button>
        </div>
      </div>

      <section className="card" style={{ gridColumn: "span 12" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <div className="small">Location</div>
            <div className="row" style={{ gap: 8 }}>
              <span className="badge">{loc ? `${loc.lat}, ${loc.lon}` : "Unknown"}</span>
              {permissionError && <span className="badge" style={{ background: "#3a2230", borderColor: "#5b2b40" }}>{permissionError}</span>}
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <span className="badge">Sunrise: {formatTimeLocal(uv?.sunrise ?? "")}</span>
            <span className="badge">Sunset: {formatTimeLocal(uv?.sunset ?? "")}</span>
          </div>
        </div>
      </section>

      <section className="card" style={{ gridColumn: "span 6" }}>
        <div className="kv">
          <div className="k">Current UV</div>
          <div className="v" style={{ fontSize: "2rem" }}>{nowUv.toFixed(1)}</div>
        </div>
        <div className="small" style={{ marginTop: 6 }}>Hourly forecast (next 24h)</div>
        <div className="list" style={{ marginTop: 8, maxHeight: 280, overflow: "auto" }}>
          {hourlyList.map((h, idx) => (
            <div className="list-item" key={idx}>
              <span>{formatTimeLocal(h.time)}</span>
              <span style={{ fontWeight: 700 }}>{h.value.toFixed(1)}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="card" style={{ gridColumn: "span 6" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <div className="k">Vitamin D estimation</div>
            <div className="v" style={{ fontSize: "1.5rem" }}>{iuPerMin.toFixed(0)} IU/min</div>
            <div className="small">Based on UV, exposure, sunscreen, clothing</div>
          </div>
        </div>

        <div style={{ marginTop: 12 }}>
          <label className="label">Body exposure (%)</label>
          <input className="input" type="range" min={0} max={100} value={bodyExposurePct} onChange={(e) => setBodyExposurePct(Number(e.target.value))} />
          <div className="small">{bodyExposurePct}%</div>
        </div>

        <div className="row" style={{ marginTop: 12 }}>
          <div style={{ flex: 1 }}>
            <label className="label">Sunscreen SPF</label>
            <input className="input" type="number" min={0} max={100} value={spf} onChange={(e) => setSpf(Number(e.target.value || 0))} />
          </div>
          <div style={{ flex: 1 }}>
            <label className="label">Clothing factor (0-1)</label>
            <input className="input" type="number" step={0.1} min={0} max={1} value={clothingFactor} onChange={(e) => setClothingFactor(Number(e.target.value || 0))} />
          </div>
        </div>
      </section>

      <section className="card" style={{ gridColumn: "span 12" }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-end" }}>
          <div>
            <div className="k">Current session</div>
            <div className="v" style={{ fontSize: "1.25rem" }}>{currentSessionMinutes.toFixed(1)} min ? {currentSessionIU.toFixed(0)} IU</div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {!sessionActive && !sessionStart && (
              <button className="button" onClick={startSession}>Start</button>
            )}
            {sessionActive && (
              <>
                <button className="button secondary" onClick={pauseSession}>Pause</button>
                <button className="button danger" onClick={() => stopSession(true)}>Stop & Save</button>
              </>
            )}
            {!sessionActive && sessionStart === null && sessionAccumulatedMs > 0 && (
              <>
                <button className="button" onClick={resumeSession}>Resume</button>
                <button className="button danger" onClick={() => { setSessionAccumulatedMs(0); }}>Reset</button>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="card" style={{ gridColumn: "span 12" }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div className="k">Daily vitamin D goal</div>
            <div className="v" style={{ fontSize: "1.1rem" }}>{Math.round(dailyTotalIU + (sessionActive ? currentSessionIU : 0))} / {dailyGoal} IU</div>
          </div>
          <div style={{ width: 360, maxWidth: "60%" }} className="progress"><span style={{ width: `${goalProgress * 100}%` }} /></div>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <input className="input" style={{ maxWidth: 200 }} type="number" min={100} step={50} value={dailyGoal} onChange={(e) => setDailyGoal(Number(e.target.value || 0))} />
          <button className="button secondary" onClick={() => { setDailyTotalIU(0); setSessionAccumulatedMs(0); setSessionStart(null); setSessionActive(false); }}>Reset Day</button>
        </div>
      </section>

      <div className="footer" style={{ gridColumn: "span 12" }}>Data from Open?Meteo. Estimates only; not medical advice.</div>
    </main>
  );
}
