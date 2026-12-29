"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GPUInitializationError,
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
  type GeoJSONSource,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  classifyAccuracy,
  type GuideWaypointDto,
  type ParticipantDto,
  type RoadFlareDto,
} from "@rastalive/contracts";
import { getFlareMeta } from "@/lib/flareHelpers";
import {
  computeDualAges,
  formatCarDistanceCallout,
  formatDualAgeBadge,
  interpolateLatLng,
  shouldShowHeading,
  type DualAgeStatus,
  type LatLngPoint,
} from "@/lib/mapHelpers";

const DEFAULT_CENTER: [number, number] = [74.27, 31.49];
const DEFAULT_ZOOM = 11;
const GLIDE_DURATION_MS = 2800;
const DISTANCE_LINE_SOURCE_ID = "dekhorasta-distance-line-src";
const DISTANCE_LINE_LAYER_ID = "dekhorasta-distance-line-layer";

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
  currentParticipantId?: string | null;
  referenceParticipantId?: string | null;
  selectedParticipantId?: string | null;
  onSelectParticipant?: (participantId: string | null) => void;
  destination?: MapDestination | null;
  activeFlares?: RoadFlareDto[];
  activeGuidePins?: GuideWaypointDto[];
  pinPlacementMode?: boolean;
  draftPinCoords?: LatLngPoint | null;
  onMapTapForPin?: (coords: LatLngPoint) => void;
}

interface MarkerAnimState {
  marker: Marker;
  rootEl: HTMLDivElement;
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

function createMarkerElements(
  displayName: string,
  onTap: () => void
): {
  rootEl: HTMLDivElement;
  dotEl: HTMLDivElement;
  arrowEl: HTMLDivElement;
  labelEl: HTMLDivElement;
  staleTagEl: HTMLSpanElement;
} {
  const rootEl = document.createElement("div");
  rootEl.setAttribute("role", "button");
  rootEl.setAttribute("tabindex", "0");
  rootEl.setAttribute("aria-label", `Select ${displayName} on map`);
  rootEl.style.display = "flex";
  rootEl.style.flexDirection = "column";
  rootEl.style.alignItems = "center";
  rootEl.style.pointerEvents = "auto";
  rootEl.style.cursor = "pointer";
  rootEl.style.padding = "4px";

  rootEl.addEventListener("click", (event) => {
    event.stopPropagation();
    onTap();
  });
  rootEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      onTap();
    }
  });

  const iconWrap = document.createElement("div");
  iconWrap.style.position = "relative";
  iconWrap.style.width = "30px";
  iconWrap.style.height = "30px";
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
  dotEl.style.width = "16px";
  dotEl.style.height = "16px";
  dotEl.style.borderRadius = "9999px";
  dotEl.style.border = "2.5px solid #ffffff";
  dotEl.style.boxShadow = "0 1px 6px rgba(0, 0, 0, 0.45)";
  dotEl.style.backgroundColor = "#10b981";
  dotEl.style.transition = "box-shadow 150ms ease, transform 150ms ease";

  iconWrap.appendChild(arrowEl);
  iconWrap.appendChild(dotEl);

  const labelEl = document.createElement("div");
  labelEl.style.marginTop = "2px";
  labelEl.style.padding = "2px 7px";
  labelEl.style.borderRadius = "9999px";
  labelEl.style.backgroundColor = "rgba(15, 23, 42, 0.90)";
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

function emptyLineGeoJson() {
  return {
    type: "FeatureCollection" as const,
    features: [],
  };
}

function pairLineGeoJson(a: LatLngPoint, b: LatLngPoint) {
  return {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: {},
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [a.lng, a.lat],
            [b.lng, b.lat],
          ],
        },
      },
    ],
  };
}

export function LiveTripMap({
  participants,
  nowMs,
  serverOffsetMs,
  styleUrl,
  currentParticipantId = null,
  referenceParticipantId = null,
  selectedParticipantId = null,
  onSelectParticipant,
  destination,
  activeFlares,
  activeGuidePins,
  pinPlacementMode = false,
  draftPinCoords = null,
  onMapTapForPin,
}: LiveTripMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const styleLoadedRef = useRef(false);
  const markersRef = useRef<Map<string, MarkerAnimState>>(new Map());
  const destMarkerRef = useRef<Marker | null>(null);
  const flareMarkersRef = useRef<Map<string, Marker>>(new Map());
  const guidePinMarkersRef = useRef<Map<string, Marker>>(new Map());
  const draftPinMarkerRef = useRef<Marker | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const hasAutoFittedRef = useRef(false);
  const onSelectRef = useRef(onSelectParticipant);
  onSelectRef.current = onSelectParticipant;
  const selectedIdRef = useRef(selectedParticipantId);
  selectedIdRef.current = selectedParticipantId;
  const pinPlacementRef = useRef(pinPlacementMode);
  pinPlacementRef.current = pinPlacementMode;
  const onMapTapForPinRef = useRef(onMapTapForPin);
  onMapTapForPinRef.current = onMapTapForPin;

  const [mapUnavailableReason, setMapUnavailableReason] = useState<string | null>(null);
  const [styleVersion, setStyleVersion] = useState(0);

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
    styleLoadedRef.current = false;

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

      map.on("load", () => {
        if (disposed) return;
        styleLoadedRef.current = true;
        try {
          if (!map.getSource(DISTANCE_LINE_SOURCE_ID)) {
            map.addSource(DISTANCE_LINE_SOURCE_ID, {
              type: "geojson",
              data: emptyLineGeoJson(),
            });
          }
          if (!map.getLayer(DISTANCE_LINE_LAYER_ID)) {
            map.addLayer({
              id: DISTANCE_LINE_LAYER_ID,
              type: "line",
              source: DISTANCE_LINE_SOURCE_ID,
              layout: {
                "line-cap": "round",
                "line-join": "round",
              },
              paint: {
                "line-color": "#34d399",
                "line-width": 2.5,
                "line-opacity": 0.85,
                "line-dasharray": [3, 3],
              },
            });
          }
          setStyleVersion((v) => v + 1);
        } catch {
          // Ignore if style was torn down during React Strict Mode double-mount.
        }
      });

      map.on("click", (event) => {
        if (disposed) return;
        if (pinPlacementRef.current) {
          onMapTapForPinRef.current?.({
            lat: Number(event.lngLat.lat.toFixed(6)),
            lng: Number(event.lngLat.lng.toFixed(6)),
          });
          return;
        }
        if (selectedIdRef.current) {
          onSelectRef.current?.(null);
        }
      });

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
    const guidePinMarkers = guidePinMarkersRef.current;

    return () => {
      disposed = true;
      styleLoadedRef.current = false;
      stopAnimationLoop();
      for (const state of markers.values()) {
        state.marker.remove();
      }
      markers.clear();
      for (const marker of flareMarkers.values()) {
        marker.remove();
      }
      flareMarkers.clear();
      for (const marker of guidePinMarkers.values()) {
        marker.remove();
      }
      guidePinMarkers.clear();
      if (draftPinMarkerRef.current) {
        draftPinMarkerRef.current.remove();
        draftPinMarkerRef.current = null;
      }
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

  // Imperatively sync numbered Guide-Me waypoint pins (#1, #2, #3) on the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    // Recreate numbered badges cleanly whenever activeGuidePins list/order changes (at most 3 pins).
    for (const marker of guidePinMarkersRef.current.values()) {
      marker.remove();
    }
    guidePinMarkersRef.current.clear();

    const pins = activeGuidePins ?? [];
    pins.forEach((pin, idx) => {
      const wrap = document.createElement("div");
      wrap.style.display = "flex";
      wrap.style.flexDirection = "column";
      wrap.style.alignItems = "center";
      wrap.style.pointerEvents = "none";

      const chip = document.createElement("div");
      chip.style.display = "flex";
      chip.style.alignItems = "center";
      chip.style.gap = "5px";
      chip.style.padding = "4px 9px";
      chip.style.borderRadius = "9999px";
      chip.style.backgroundColor = "rgba(67, 56, 202, 0.96)";
      chip.style.border = "2px solid #ffffff";
      chip.style.color = "#ffffff";
      chip.style.fontSize = "11px";
      chip.style.fontWeight = "700";
      chip.style.whiteSpace = "nowrap";
      chip.style.boxShadow = "0 2px 10px rgba(0, 0, 0, 0.5)";

      const num = document.createElement("span");
      num.style.display = "inline-flex";
      num.style.alignItems = "center";
      num.style.justifyContent = "center";
      num.style.width = "16px";
      num.style.height = "16px";
      num.style.borderRadius = "9999px";
      num.style.backgroundColor = "#eef2ff";
      num.style.color = "#312e81";
      num.style.fontSize = "10px";
      num.style.fontWeight = "800";
      num.textContent = String(idx + 1);

      const text = document.createElement("span");
      text.textContent = pin.label;

      chip.appendChild(num);
      chip.appendChild(text);
      wrap.appendChild(chip);

      const marker = new Marker({ element: wrap, anchor: "bottom" })
        .setLngLat([pin.lng, pin.lat])
        .addTo(map);
      guidePinMarkersRef.current.set(pin.id, marker);
    });
  }, [activeGuidePins, mapUnavailableReason]);

  // Cursor & draft pin marker while placing a Guide Pin.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    map.getCanvas().style.cursor = pinPlacementMode ? "crosshair" : "";

    if (draftPinMarkerRef.current) {
      draftPinMarkerRef.current.remove();
      draftPinMarkerRef.current = null;
    }

    if (pinPlacementMode && draftPinCoords) {
      const dot = document.createElement("div");
      dot.style.width = "20px";
      dot.style.height = "20px";
      dot.style.borderRadius = "9999px";
      dot.style.backgroundColor = "#818cf8";
      dot.style.border = "3px solid #ffffff";
      dot.style.boxShadow = "0 0 0 6px rgba(129, 140, 248, 0.45)";
      dot.style.pointerEvents = "none";

      draftPinMarkerRef.current = new Marker({ element: dot, anchor: "center" })
        .setLngLat([draftPinCoords.lng, draftPinCoords.lat])
        .addTo(map);
    }
  }, [pinPlacementMode, draftPinCoords, mapUnavailableReason]);

  // Resolve active reference participant: defaults to local user when they have a valid GPS fix.
  const referenceParticipant = useMemo(() => {
    if (referenceParticipantId) {
      const explicit = participants.find(
        (p) => p.id === referenceParticipantId && p.location !== null
      );
      if (explicit) return explicit;
    }
    if (currentParticipantId) {
      const selfEntry = participants.find(
        (p) => p.id === currentParticipantId && p.location !== null
      );
      if (selfEntry) return selfEntry;
    }
    return null;
  }, [participants, referenceParticipantId, currentParticipantId]);

  const selectedParticipant = useMemo(() => {
    if (!selectedParticipantId) return null;
    return participants.find((p) => p.id === selectedParticipantId) ?? null;
  }, [participants, selectedParticipantId]);

  // Imperatively sync markers, glide animations, selection rings, heading arrows, and dual-age badges.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || mapUnavailableReason) return;

    const activeIds = new Set<string>();
    let needsAnimation = false;
    const locationsForFit: LatLngPoint[] = [];

    for (const participant of participants) {
      const loc = participant.location;
      if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) continue;

      activeIds.add(participant.id);
      locationsForFit.push({ lat: loc.lat, lng: loc.lng });

      const ages = computeDualAges(loc, nowMs, serverOffsetMs);
      const showArrow =
        !ages.positionStale &&
        ages.freshness !== "STALE" &&
        shouldShowHeading(loc.speedMps, loc.headingDeg);
      const isSelected = selectedParticipantId === participant.id;
      const isSelf = currentParticipantId === participant.id;
      const displayLabel = isSelf ? `${participant.displayName} (You)` : participant.displayName;

      let state = markersRef.current.get(participant.id);

      if (!state) {
        const pid = participant.id;
        const els = createMarkerElements(displayLabel, () => {
          onSelectRef.current?.(selectedIdRef.current === pid ? null : pid);
        });
        const initialPos: LatLngPoint = { lat: loc.lat, lng: loc.lng };
        const marker = new Marker({ element: els.rootEl, anchor: "center" })
          .setLngLat([initialPos.lng, initialPos.lat])
          .addTo(map);

        state = {
          marker,
          rootEl: els.rootEl,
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
        state.labelEl.textContent = displayLabel;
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
      state.dotEl.style.boxShadow = isSelected
        ? "0 0 0 5px rgba(56, 189, 248, 0.7), 0 2px 8px rgba(0, 0, 0, 0.55)"
        : "0 1px 6px rgba(0, 0, 0, 0.45)";
      state.dotEl.style.transform = isSelected ? "scale(1.18)" : "scale(1)";
      state.labelEl.style.border = isSelected
        ? "1.5px solid #38bdf8"
        : "1px solid rgba(148, 163, 184, 0.25)";
      state.rootEl.style.zIndex = isSelected ? "20" : isSelf ? "10" : "5";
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

    if (destination && Number.isFinite(destination.lat) && Number.isFinite(destination.lng)) {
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
  }, [
    participants,
    nowMs,
    serverOffsetMs,
    mapUnavailableReason,
    ensureAnimationLoop,
    destination,
    selectedParticipantId,
    currentParticipantId,
  ]);

  // Update subtle dashed direct-distance line between reference car and selected car.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current || mapUnavailableReason) return;

    const source = map.getSource(DISTANCE_LINE_SOURCE_ID) as GeoJSONSource | undefined;
    if (!source) return;

    if (
      selectedParticipant?.location &&
      referenceParticipant?.location &&
      selectedParticipant.id !== referenceParticipant.id
    ) {
      source.setData(
        pairLineGeoJson(
          { lat: referenceParticipant.location.lat, lng: referenceParticipant.location.lng },
          { lat: selectedParticipant.location.lat, lng: selectedParticipant.location.lng }
        )
      );
    } else {
      source.setData(emptyLineGeoJson());
    }
  }, [selectedParticipant, referenceParticipant, mapUnavailableReason, styleVersion]);

  const mapPoints = useMemo(() => {
    const pts: LatLngPoint[] = participants
      .map((p) => p.location)
      .filter(
        (loc): loc is NonNullable<ParticipantDto["location"]> =>
          loc !== null && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)
      )
      .map((loc) => ({ lat: loc.lat, lng: loc.lng }));
    if (destination && Number.isFinite(destination.lat) && Number.isFinite(destination.lng)) {
      pts.push({ lat: destination.lat, lng: destination.lng });
    }
    for (const pin of activeGuidePins ?? []) {
      if (Number.isFinite(pin.lat) && Number.isFinite(pin.lng)) {
        pts.push({ lat: pin.lat, lng: pin.lng });
      }
    }
    return pts;
  }, [participants, destination, activeGuidePins]);

  const handleRecenter = useCallback(() => {
    const map = mapRef.current;
    if (!map || mapPoints.length === 0) return;
    if (mapPoints.length === 1) {
      const only = mapPoints[0];
      if (only) {
        map.easeTo({ center: [only.lng, only.lat], zoom: 14, duration: 400 });
      }
      return;
    }
    const bounds = new LngLatBounds();
    for (const pt of mapPoints) {
      bounds.extend([pt.lng, pt.lat]);
    }
    map.fitBounds(bounds, { padding: 64, maxZoom: 15, duration: 400 });
  }, [mapPoints]);

  const selectedCallout = useMemo(() => {
    if (!selectedParticipant) return null;
    const isTargetSelf = selectedParticipant.id === currentParticipantId;
    const isReferenceSelf = referenceParticipant?.id === currentParticipantId;
    const callout = formatCarDistanceCallout({
      targetLocation: selectedParticipant.location
        ? { lat: selectedParticipant.location.lat, lng: selectedParticipant.location.lng }
        : null,
      referenceLocation: referenceParticipant?.location
        ? { lat: referenceParticipant.location.lat, lng: referenceParticipant.location.lng }
        : null,
      referenceLabel: referenceParticipant?.displayName ?? "Reference",
      isReferenceSelf,
      isTargetSelf,
    });
    const ages = selectedParticipant.location
      ? computeDualAges(selectedParticipant.location, nowMs, serverOffsetMs)
      : null;
    const badge = ages ? formatDualAgeBadge(ages) : null;
    return {
      participant: selectedParticipant,
      callout,
      badge,
      isTargetSelf,
    };
  }, [selectedParticipant, referenceParticipant, currentParticipantId, nowMs, serverOffsetMs]);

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
              const badge = ages ? formatDualAgeBadge(ages) : null;
              const accTier = loc ? classifyAccuracy(loc.accuracyM, false) : null;
              const callout = formatCarDistanceCallout({
                targetLocation: loc ? { lat: loc.lat, lng: loc.lng } : null,
                referenceLocation: referenceParticipant?.location
                  ? {
                      lat: referenceParticipant.location.lat,
                      lng: referenceParticipant.location.lng,
                    }
                  : null,
                referenceLabel: referenceParticipant?.displayName ?? "Reference",
                isReferenceSelf: referenceParticipant?.id === currentParticipantId,
                isTargetSelf: p.id === currentParticipantId,
              });
              return (
                <li
                  key={p.id}
                  onClick={() =>
                    onSelectParticipant?.(selectedParticipantId === p.id ? null : p.id)
                  }
                  className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                    selectedParticipantId === p.id
                      ? "border-sky-500/70 bg-slate-950"
                      : "border-slate-800 bg-slate-950/70"
                  }`}
                >
                  <div>
                    <div className="font-semibold text-slate-100">
                      {p.displayName}
                      {p.id === currentParticipantId ? " (You)" : ""}
                    </div>
                    <div className="text-slate-400">
                      {badge ? (
                        <>
                          {badge.primaryLabel}
                          {accTier === "APPROXIMATE" || accTier === "DEGRADED"
                            ? ` · ${accTier.toLowerCase()} (±${Math.round(loc!.accuracyM)}m)`
                            : ""}
                        </>
                      ) : (
                        "No GPS fix yet"
                      )}
                    </div>
                  </div>
                  <span className="text-right font-mono text-[11px] text-slate-300">
                    {callout.distanceText}
                  </span>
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

      {/* Pin placement helper pill (offset below floating header) */}
      {pinPlacementMode ? (
        <div className="pointer-events-none absolute left-1/2 top-20 z-20 -translate-x-1/2 rounded-full border border-indigo-400/70 bg-indigo-950/95 px-3.5 py-1.5 text-xs font-semibold text-indigo-100 shadow-lg">
          {draftPinCoords ? "Pin placed — confirm label below" : "Tap map to place Guide Pin"}
        </div>
      ) : null}

      {/* Selected Car Direct-Distance Callout */}
      {selectedCallout ? (
        <div
          role="region"
          aria-label="Selected vehicle distance"
          className="absolute left-3 top-20 z-20 max-w-[260px] rounded-xl border border-sky-500/60 bg-slate-950/92 px-3 py-2.5 text-xs shadow-xl backdrop-blur-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate font-semibold text-slate-50">
                {selectedCallout.participant.displayName}
                {selectedCallout.isTargetSelf ? " (You)" : ""}
              </div>
              <div
                className={`mt-0.5 font-medium ${
                  selectedCallout.callout.hasDistance ? "text-emerald-300" : "text-amber-200"
                }`}
              >
                {selectedCallout.callout.distanceText}
              </div>
              {selectedCallout.badge ? (
                <div className="mt-1 text-[11px] text-slate-400">
                  {selectedCallout.badge.primaryLabel}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="Close distance callout"
              onClick={() => onSelectParticipant?.(null)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-700 text-slate-300 hover:bg-slate-800"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      <button
        type="button"
        disabled={mapPoints.length === 0}
        onClick={handleRecenter}
        title={mapPoints.length === 0 ? "No active pins to recenter yet" : "Fit all active cars"}
        className="absolute right-3 top-20 z-20 min-h-[40px] rounded-xl border border-slate-700/80 bg-slate-900/90 px-3 text-xs font-medium text-slate-100 shadow-lg backdrop-blur-xs hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
      >
        Recenter
      </button>
    </div>
  );
}
