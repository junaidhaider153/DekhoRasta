# System Architecture Overview — RastaLive

**Version:** 1.3 | **Date:** 2026-12-22

---

## 1. Hybrid Trip-Room Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients (Zero-Install Web Viewers + Foreground/Native Senders)"]
        WV["Zero-Install Web Viewer<br/>Next.js >=16.5.3 + MapLibre v6.23<br/>Friends • Guardians • Guide"]
        WS["Web Foreground Sender (P1)<br/>watchPosition + Accuracy Gate<br/>Wake Lock • 1-Tap Flares"]
        NS["Native Companion Sender (P2)<br/>Expo / React Native<br/>Android FGS • iOS Always"]
    end

    subgraph Control["Modular Monolith Backend (Node 24.11 + Express 5 + Socket.IO 4.8)"]
        API["REST API + Socket.IO Gateway<br/>JWT Auth • Rate Limits • Zod 4<br/>Latest-Value GPS vs Durable Flares"]
        GRD["Guardian Anomaly Engine (P2)<br/>Off-Route >500m/45s • Stop >5m<br/>Advisory Check-In Alerts"]
        API --> GRD
    end

    subgraph Storage["Data, Scale & Open Geo Services"]
        PG[("PostgreSQL 16 + PostGIS 3.4<br/>trip_rooms • live_locations (UPSERT)<br/>road_flares • guide_waypoints • receipts")]
        RD[("Redis Adapter<br/>Deferred until Multi-Node")]
        GEO["Open Geo Services ($0 Trial)<br/>OpenFreeMap Vector Tiles<br/>Cached OSRM Proxy + Google Maps Deep-Link"]
    end

    WV <-->|"HTTPS / WSS"| API
    WS <-->|"HTTPS / WSS"| API
    NS <-->|"HTTPS / WSS"| API
    API --> PG
    GRD --> PG
    API -.->|"Scale Phase Only"| RD
    API --> GEO
    WV -->|"Vector Tiles"| GEO
```

---

## 2. Dual Delivery Semantics: Latest-Value GPS vs. Durable Road Flares

```mermaid
sequenceDiagram
    autonumber
    participant CarA as Traveler Car A
    participant API as Express 5 / Socket.IO
    participant DB as PostgreSQL + PostGIS
    participant CarB as Traveler Car B / Viewer

    Note over CarA,CarB: 1) Latest-Value GPS (Replaceable, Never Replayed Stale)
    CarA->>API: location:update (lat, lng, acc, seq)
    API->>API: Verify JWT + accuracy gate + rate limit (6/10s)
    API->>DB: Guarded UPSERT live_locations (single rolling row, FOR SHARE OF r, p)
    API-->>CarB: trip:location (broadcast immediately)

    Note over CarA,CarB: 2) Durable Road Flare (Persisted Before Ack + Receipts)
    CarA->>API: roadflare:create (idempotencyKey, FUEL, lat, lng)
    API->>DB: INSERT road_flares (ACTIVE, TTL 15m) -> COMMIT
    API-->>CarA: ack { ok: true, flareId } (LOCAL_PENDING -> ACCEPTED)
    API-->>CarB: roadflare:created (stable flareId)
    Note over CarB,API: After launch (P1.2): receipts
    CarB->>API: roadflare:receipt (DELIVERED / ACKNOWLEDGED)
    API->>DB: UPSERT event_receipts
    API-->>CarA: roadflare:status (deliveredCount, ackCount)

    Note over CarA,CarB: 3) Atomic Kill Room (Immediate Revocation & Active Purge)
    CarA->>API: POST /api/v1/trips/:id/end { action: "KILL" }
    API->>DB: BEGIN -> status=KILLED, revoke invites, DELETE live_locations/flares/pins -> COMMIT
    API-->>CarB: trip:killed -> disconnectSockets(true)
```
