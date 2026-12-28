"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GPUInitializationError,
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  classifyAccuracy,
  haversineMeters,
  type ParticipantDto,
  type RoadFlareDto,
} from "@rastalive/contracts";
import { getFlareMeta } from "@/lib/flareHelpers";
import {
  computeDualAges,
  formatDirectDistance,
  interpolateLatLng,
  shouldShowHeading,
  type DualAgeStatus,
  type LatLngPoint,
} from "@/lib/mapHelpers";

const DEFAULT_CENTER: [number, number] = [74.27, 31.49];
const DEFAULT_ZOOM = 11;
const GLIDE_DURATION_MS = 2800;

export interface MapDestination {
  label: string;
  lat: number;
  lng: number;
}

export interface LiveTripMapProps {
  participants: ParticipantDto[];
  nowMs: number;
  serverOffsetMs: number;
  styleUrl: string;
  referenceParticipantId?: string | null;
  destination?: MapDestination | null;
  activeFlares?: RoadFlareDto[];
}

interface MarkerAnimState {
  marker: Marker;
  dotEl: HTMLDivElement;
  arrowEl: HTMLDivElement;
  labelEl: HTMLDivElement;
  staleTagEl: HTMLSpanElement;
  currentPos: LatLngPoint;
  startPos: LatLngPoint;
  targetPos: LatLngPoint;
  startTimeMs: number;
  durationMs: number;
  animating: boolean;
  lastLat: number;
  lastLng: number;
}

function freshnessColorClass(ages: DualAgeStatus): string {
  if (ages.positionStale || ages.freshness === "STALE") {
    return "#ef4444";
  }
  if (ages.freshness === "WEAK_SIGNAL") {
    return "#f59e0b";
  }
  return "#10b981";
}

function createMarkerElements(displayName: string): {
  rootEl: HTMLDivElement;
  dotEl: HTMLDivElement;
  arrowEl: HTMLDivElement;
  labelEl: HTMLDivElement;
  staleTagEl: HTMLSpanElement;
} {
  const rootEl = document.createElement("div");
  rootEl.style.display = "flex";
  rootEl.style.flexDirection = "column";
  rootEl.style.alignItems = "center";
  rootEl.style.pointerEvents = "none";

  const iconWrap = document.createElement("div");
  iconWrap.style.position = "relative";
  iconWrap.style.width = "28px";
  iconWrap.style.height = "28px";
  iconWrap.style.display = "flex";
  iconWrap.style.alignItems = "center";
  iconWrap.style.justifyContent = "center";

  const arrowEl = document.createElement("div");
  arrowEl.style.position = "absolute";
  arrowEl.style.inset = "0";
  arrowEl.style.display = "none";
  arrowEl.style.alignItems = "flex-start";
  arrowEl.style.justifyContent = "center";
  arrowEl.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M6 0L11 10H1L6 0Z" fill="#f8fafc" stroke="#0f172a" stroke-width="1.2"/></svg>';

  const dotEl = document.createElement("div");
  dotEl.style.width = "14px";
  dotEl.style.height = "14px";
  dotEl.style.borderRadius = "9999px";
  dotEl.style.border = "2px solid #ffffff";
  dotEl.style.boxShadow = "0 1px 6px rgba(0, 0, 0, 0.45)";
  dotEl.style.backgroundColor = "#10b981";

  iconWrap.appendChild(arrowEl);
  iconWrap.appendChild(dotEl);

  const labelEl = document.createElement("div");
  labelEl.style.marginTop = "2px";
  labelEl.style.padding = "2px 6px";
  labelEl.style.borderRadius = "9999px";
  labelEl.style.backgroundColor = "rgba(15, 23, 42, 0.88)";
  labelEl.style.color = "#f8fafc";
  labelEl.style.fontSize = "11px";
  labelEl.style.fontWeight = "600";
  labelEl.style.whiteSpace = "nowrap";
  labelEl.style.boxShadow = "0 1px 4px rgba(0, 0, 0, 0.35)";
  labelEl.textContent = displayName;

  const staleTagEl = document.createElement("span");
  staleTagEl.style.display = "none";
  staleTagEl.style.marginTop = "2px";
  staleTagEl.style.padding = "1px 5px";
  staleTagEl.style.borderRadius = "4px";
  staleTagEl.style.backgroundColor = "#7f1d1d";
  staleTagEl.style.color = "#fecaca";
  staleTagEl.style.fontSize = "10px";
  staleTagEl.style.fontWeight = "600";
  staleTagEl.style.whiteSpace = "nowrap";
  staleTagEl.textContent = "GPS not updating";

  rootEl.appendChild(iconWrap);
  rootEl.appendChild(labelEl);
  rootEl.appendChild(staleTagEl);

  return { rootEl, dotEl, arrowEl, labelEl, staleTagEl };
}

export function LiveTripMap({
  participants,
  nowMs,
  serverOffsetMs,
  styleUrl,
  referenceParticipantId,
  destination,
  activeFlares,
}: LiveTripMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, MarkerAnimState>>(new Map());
  const destMarkerRef = useRef<Marker | null>(null);
  const flareMarkersRef = useRef<Map<string, Marker>>(new Map());
  const rafIdRef = useRef<number | null>(null);
  const hasAutoFittedRef = useRef(false);
  const [mapUnavailableReason, setMapUnavailableReason] = useState<string | null>(null);

  const stopAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const ensureAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      return;
    }

    const step = (frameNow: number) => {
      let anyAnimating = false;

      for (const state of markersRef.current.values()) {
        if (!state.animating) continue;
        const progress =
          state.durationMs > 0 ? (frameNow - state.startTimeMs) / state.durationMs : 1;
        const nextPos = interpolateLatLng(state.startPos, state.targetPos, progress);
        state.currentPos = nextPos;
        state.marker.setLngLat([nextPos.lng, nextPos.lat]);
        if (progress >= 1) {
          state.animating = false;
        } else {
          anyAnimating = true;
        }
      }

      if (anyAnimating) {
        rafIdRef.current = requestAnimationFrame(step);
      } else {
        rafIdRef.current = null;
      }
    };

    rafIdRef.current = requestAnimationFrame(step);
  }, []);

  // Single imperative MapLibre GL JS v6 instance with strict React 19 cleanup.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    hasAutoFittedRef.current = false;

    try {
      const workerUrl = new URL(
        "maplibre-gl/dist/maplibre-gl-worker.mjs",
        import.meta.url
      ).toString();
      setWorkerUrl(workerUrl);

      const map = new MapLibreMap({
        container,
        style: styleUrl,
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        attributionControl: { compact: true },
      });

      mapRef.current = map;

      map.on("error", (event) => {
        if (disposed) return;
        const err = event.error;
        if (err instanceof GPUInitializationError) {
          setMapUnavailableReason("WebGL2 is unavailable on this device. Showing list view.");
        }
      });
    } catch (err) {
      if (err instanceof GPUInitializationError) {
        setMapUnavailableReason("WebGL2 is unavailable on this device. Showing list view.");
      } else {
        setMapUnavailableReason("Map renderer could not start. Showing list view.");
      }
    }

    const markers = markersRef.current;
    const flareMarkers = flareMarkersRef.current;

    return () => {
      disposed = true;
      stopAnimationLoop();
      for (const state of markers.values()) {
        state.marker.remove();
      }
      markers.clear();
      for (const marker of flareMarkers.values()) {
        marker.remove();
      }
      flareMarkers.clear();
      if (destMarkerRef.current) {
        destMarkerRef.current.remove();
        destMarkerRef.current = null;
      }
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, [styleUrl, stopAnimationLoop]);

  // Imperatively sync destination marker if present.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    if (!destination) {
      if (destMarkerRef.current) {
        destMarkerRef.current.remove();
        destMarkerRef.current = null;
      }
      return;
    }

    if (destMarkerRef.current) {
      destMarkerRef.current.remove();
      destMarkerRef.current = null;
    }

    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.alignItems = "center";
    wrap.style.pointerEvents = "none";

    const pin = document.createElement("div");
    pin.style.width = "18px";
    pin.style.height = "18px";
    pin.style.borderRadius = "9999px";
    pin.style.backgroundColor = "#f59e0b";
    pin.style.border = "2.5px solid #ffffff";
    pin.style.boxShadow = "0 2px 6px rgba(0, 0, 0, 0.45)";

    const label = document.createElement("div");
    label.style.marginTop = "2px";
    label.style.padding = "2px 6px";
    label.style.borderRadius = "6px";
    label.style.backgroundColor = "rgba(120, 53, 15, 0.92)";
    label.style.color = "#fef3c7";
    label.style.fontSize = "11px";
    label.style.fontWeight = "600";
    label.style.whiteSpace = "nowrap";
    label.textContent = `Dest: ${destination.label}`;

    wrap.appendChild(pin);
    wrap.appendChild(label);

    destMarkerRef.current = new Marker({ element: wrap, anchor: "center" })
      .setLngLat([destination.lng, destination.lat])
      .addTo(map);
  }, [destination, mapUnavailableReason]);

  // Imperatively sync active Road Flare markers on the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    const flares = activeFlares ?? [];
    const activeFlareIds = new Set<string>();

    for (const flare of flares) {
      activeFlareIds.add(flare.id);
      if (flareMarkersRef.current.has(flare.id)) continue;

      const meta = getFlareMeta(flare.flareType);
      const badge = document.createElement("div");
      badge.style.display = "flex";
      badge.style.alignItems = "center";
      badge.style.gap = "4px";
      badge.style.padding = "3px 8px";
      badge.style.borderRadius = "9999px";
      badge.style.backgroundColor = meta.urgent
        ? "rgba(185, 28, 28, 0.95)"
        : "rgba(180, 83, 9, 0.95)";
      badge.style.border = "1.5px solid #ffffff";
      badge.style.color = "#ffffff";
      badge.style.fontSize = "11px";
      badge.style.fontWeight = "700";
      badge.style.whiteSpace = "nowrap";
      badge.style.boxShadow = "0 2px 8px rgba(0, 0, 0, 0.45)";
      badge.style.pointerEvents = "none";
      badge.textContent = `${meta.icon} ${meta.label} · ${flare.displayName}`;

      const marker = new Marker({ element: badge, anchor: "bottom" })
        .setLngLat([flare.lng, flare.lat])
        .addTo(map);
      flareMarkersRef.current.set(flare.id, marker);
    }

    for (const [id, marker] of flareMarkersRef.current.entries()) {
      if (!activeFlareIds.has(id)) {
        marker.remove();
        flareMarkersRef.current.delete(id);
      }
    }
  }, [activeFlares, mapUnavailableReason]);

  // Imperatively sync markers, glide animations, heading arrows, and dual-age badges.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    const activeIds = new Set<string>();
    let needsAnimation = false;
    const locationsForFit: LatLngPoint[] = [];

    for (const participant of participants) {
      const loc = participant.location;
      if (!loc) continue;

      activeIds.add(participant.id);
      locationsForFit.push({ lat: loc.lat, lng: loc.lng });

      const ages = computeDualAges(loc, nowMs, serverOffsetMs);
      const showArrow =
        !ages.positionStale &&
        ages.freshness !== "STALE" &&
        shouldShowHeading(loc.speedMps, loc.headingDeg);

      let state = markersRef.current.get(participant.id);

      if (!state) {
        const els = createMarkerElements(participant.displayName);
        const initialPos: LatLngPoint = { lat: loc.lat, lng: loc.lng };
        const marker = new Marker({ element: els.rootEl, anchor: "center" })
          .setLngLat([initialPos.lng, initialPos.lat])
          .addTo(map);

        state = {
          marker,
          dotEl: els.dotEl,
          arrowEl: els.arrowEl,
          labelEl: els.labelEl,
          staleTagEl: els.staleTagEl,
          currentPos: initialPos,
          startPos: initialPos,
          targetPos: initialPos,
          startTimeMs: performance.now(),
          durationMs: GLIDE_DURATION_MS,
          animating: false,
          lastLat: loc.lat,
          lastLng: loc.lng,
        };
        markersRef.current.set(participant.id, state);
      } else {
        state.labelEl.textContent = participant.displayName;
        const coordsChanged = loc.lat !== state.lastLat || loc.lng !== state.lastLng;

        if (ages.positionStale || ages.freshness === "STALE") {
          // CLIENT_SPEC.md §4: never animate a stale marker.
          state.animating = false;
          state.currentPos = { lat: loc.lat, lng: loc.lng };
          state.targetPos = { lat: loc.lat, lng: loc.lng };
          state.lastLat = loc.lat;
          state.lastLng = loc.lng;
          state.marker.setLngLat([loc.lng, loc.lat]);
        } else if (coordsChanged) {
          state.startPos = { ...state.currentPos };
          state.targetPos = { lat: loc.lat, lng: loc.lng };
          state.startTimeMs = performance.now();
          state.durationMs = GLIDE_DURATION_MS;
          state.animating = true;
          state.lastLat = loc.lat;
          state.lastLng = loc.lng;
        }
      }

      state.dotEl.style.backgroundColor = freshnessColorClass(ages);
      state.staleTagEl.style.display = ages.positionStale ? "inline-block" : "none";

      if (showArrow && typeof loc.headingDeg === "number") {
        state.arrowEl.style.display = "flex";
        state.arrowEl.style.transform = `rotate(${Math.round(loc.headingDeg)}deg)`;
      } else {
        state.arrowEl.style.display = "none";
      }

      if (state.animating) {
        needsAnimation = true;
      }
    }

    // Remove markers for participants who stopped sharing or disconnected.
    for (const [id, state] of markersRef.current.entries()) {
      if (!activeIds.has(id)) {
        state.marker.remove();
        markersRef.current.delete(id);
      }
    }

    if (needsAnimation) {
      ensureAnimationLoop();
    }

    if (destination) {
      locationsForFit.push({ lat: destination.lat, lng: destination.lng });
    }

    // Auto-center once on the first active fix or destination.
    if (!hasAutoFittedRef.current && locationsForFit.length > 0) {
      hasAutoFittedRef.current = true;
      if (locationsForFit.length === 1) {
        const only = locationsForFit[0];
        if (only) {
          map.easeTo({ center: [only.lng, only.lat], zoom: 14, duration: 500 });
        }
      } else {
        const bounds = new LngLatBounds();
        for (const pt of locationsForFit) {
          bounds.extend([pt.lng, pt.lat]);
        }
        map.fitBounds(bounds, { padding: 64, maxZoom: 15, duration: 500 });
      }
    }
  }, [participants, nowMs, serverOffsetMs, mapUnavailableReason, ensureAnimationLoop, destination]);

  const handleRecenter = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const pts: LatLngPoint[] = participants
      .map((p) => p.location)
      .filter((loc): loc is NonNullable<ParticipantDto["location"]> => loc !== null)
      .map((loc) => ({ lat: loc.lat, lng: loc.lng }));
    if (destination) {
      pts.push({ lat: destination.lat, lng: destination.lng });
    }
    if (pts.length === 0) return;
    if (pts.length === 1) {
      const only = pts[0];
      if (only) {
        map.easeTo({ center: [only.lng, only.lat], zoom: 14, duration: 400 });
      }
      return;
    }
    const bounds = new LngLatBounds();
    for (const pt of pts) {
      bounds.extend([pt.lng, pt.lat]);
    }
    map.fitBounds(bounds, { padding: 64, maxZoom: 15, duration: 400 });
  }, [participants, destination]);

  const referenceLocation = useMemo(() => {
    if (referenceParticipantId) {
      const match = participants.find((p) => p.id === referenceParticipantId);
      if (match?.location) return match.location;
    }
    return participants.find((p) => p.location !== null)?.location ?? null;
  }, [participants, referenceParticipantId]);

  if (mapUnavailableReason) {
    return (
      <div className="flex h-full w-full flex-col gap-3 overflow-y-auto bg-slate-900 p-4">
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          {mapUnavailableReason}
        </div>
        {participants.length === 0 ? (
          <p className="text-sm text-slate-400">Waiting for participants...</p>
        ) : (
          <ul className="space-y-2">
            {participants.map((p) => {
              const loc = p.location;
              const ages = loc ? computeDualAges(loc, nowMs, serverOffsetMs) : null;
              const accTier = loc ? classifyAccuracy(loc.accuracyM, false) : null;
              const directDist =
                loc && referenceLocation && p.id !== referenceLocation.participantId
                  ? formatDirectDistance(
                      haversineMeters(
                        referenceLocation.lat,
                        referenceLocation.lng,
                        loc.lat,
                        loc.lng
                      )
                    )
                  : null;
              return (
                <li
                  key={p.id}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div>
                    <div className="font-semibold text-slate-100">{p.displayName}</div>
                    <div className="text-slate-400">
                      {loc && ages ? (
                        <>
                          {ages.freshness} ({Math.round(ages.connectionAgeSec)}s)
                          {ages.positionStale ? " · GPS not updating" : ""}
                          {accTier === "APPROXIMATE" || accTier === "DEGRADED"
                            ? ` · ${accTier.toLowerCase()} (±${Math.round(loc.accuracyM)}m)`
                            : ""}
                        </>
                      ) : (
                        "No GPS fix yet"
                      )}
                    </div>
                  </div>
                  {directDist ? (
                    <span className="font-mono text-slate-300">{directDist}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full" aria-label="Live convoy map" />
      <button
        type="button"
        onClick={handleRecenter}
        className="absolute right-3 top-3 z-10 rounded-md border border-slate-700 bg-slate-900/90 px-3 py-1.5 text-xs font-medium text-slate-100 shadow hover:bg-slate-800"
      >
        Recenter
      </button>
    </div>
  );
}
