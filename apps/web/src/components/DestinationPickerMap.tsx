"use client";

import { useEffect, useRef, useState } from "react";
import {
  GPUInitializationError,
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

const DEFAULT_CENTER: [number, number] = [74.27, 31.49];
const DEFAULT_ZOOM = 10;

export interface PickedCoordinates {
  lat: number;
  lng: number;
}

export interface DestinationPickerMapProps {
  styleUrl: string;
  value: PickedCoordinates | null;
  onChange: (coords: PickedCoordinates | null) => void;
}

export function DestinationPickerMap({
  styleUrl,
  value,
  onChange,
}: DestinationPickerMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markerRef = useRef<Marker | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [unavailable, setUnavailable] = useState(false);

  // Single imperative MapLibre GL 6 instance with strict React 19 cleanup.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;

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

      map.on("click", (event) => {
        if (disposed) return;
        const lat = Number(event.lngLat.lat.toFixed(6));
        const lng = Number(event.lngLat.lng.toFixed(6));
        onChangeRef.current({ lat, lng });
      });

      map.on("error", (event) => {
        if (disposed) return;
        if (event.error instanceof GPUInitializationError) {
          setUnavailable(true);
        }
      });
    } catch {
      setUnavailable(true);
    }

    return () => {
      disposed = true;
      if (markerRef.current) {
        markerRef.current.remove();
        markerRef.current = null;
      }
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, [styleUrl]);

  // Imperatively sync destination marker when `value` changes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || unavailable) return;

    if (!value) {
      if (markerRef.current) {
        markerRef.current.remove();
        markerRef.current = null;
      }
      return;
    }

    if (!markerRef.current) {
      const pinEl = document.createElement("div");
      pinEl.style.width = "20px";
      pinEl.style.height = "20px";
      pinEl.style.borderRadius = "9999px";
      pinEl.style.backgroundColor = "#f59e0b";
      pinEl.style.border = "3px solid #ffffff";
      pinEl.style.boxShadow = "0 2px 8px rgba(0, 0, 0, 0.45)";
      markerRef.current = new Marker({ element: pinEl, anchor: "center" })
        .setLngLat([value.lng, value.lat])
        .addTo(map);
    } else {
      markerRef.current.setLngLat([value.lng, value.lat]);
    }
  }, [value, unavailable]);

  if (unavailable) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-200">
        Interactive map is unavailable on this device (WebGL2 required). You can still create the
        trip without a destination pin.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative h-56 w-full overflow-hidden rounded-lg border border-slate-700">
        <div
          ref={containerRef}
          className="h-full w-full"
          aria-label="Tap map to select destination"
        />
        <div className="pointer-events-none absolute left-2 top-2 rounded bg-slate-950/85 px-2.5 py-1 text-[11px] font-medium text-slate-200">
          {value ? "Destination pinned · tap elsewhere to move" : "Tap anywhere on map to pin destination"}
        </div>
      </div>
      {value ? (
        <div className="flex items-center justify-between text-xs text-slate-300">
          <span className="font-mono text-[11px] text-amber-300">
            Pin set ({value.lat.toFixed(4)}, {value.lng.toFixed(4)})
          </span>
          <button
            type="button"
            onClick={() => onChange(null)}
            className="rounded border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
          >
            Clear pin
          </button>
        </div>
      ) : null}
    </div>
  );
}
