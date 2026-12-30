import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy & Terms — DekhoRasta",
  description:
    "Plain-language privacy guarantees, ephemeral location retention, and terms of use for DekhoRasta.",
};

export default function PrivacyPage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="flex items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            DekhoRasta
          </p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-50">
            Privacy &amp; Terms of Use
          </h1>
          <p className="mt-1 text-xs text-slate-400">
            Ephemeral live convoy coordination · Zero permanent GPS history
          </p>
        </div>
        <Link
          href="/"
          className="inline-flex min-h-[42px] shrink-0 items-center rounded-xl border border-slate-700 bg-slate-900 px-3.5 text-xs font-semibold text-slate-200 hover:bg-slate-800"
        >
          ← Home
        </Link>
      </header>

      <section className="rounded-2xl border border-emerald-900/60 bg-emerald-950/30 p-4 text-xs leading-relaxed text-emerald-100">
        <strong className="font-semibold text-emerald-300">Core Privacy Promise:</strong>{" "}
        DekhoRasta creates one temporary room per journey. We keep only your single latest
        position while you actively share — never a permanent breadcrumb trail — and Kill Room
        erases active trip data immediately.
      </section>

      <article className="space-y-6 text-sm leading-relaxed text-slate-300">
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">1. What We Collect</h2>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <strong className="text-slate-100">Trip profile you type:</strong> your display
              name, vehicle type, and optional vehicle note. No account, email address, phone
              number, or national ID is required.
            </li>
            <li>
              <strong className="text-slate-100">Latest live position only:</strong> while you
              choose to share, we store a single rolling coordinate for your active session — not
              a historical GPS route trail.
            </li>
            <li>
              <strong className="text-slate-100">Temporary trip alerts:</strong> Road Flares and
              destination/guide pins you post, along with their position, until they are resolved,
              expire, or the trip ends.
            </li>
            <li>
              <strong className="text-slate-100">Abuse-protection data:</strong> network IP
              address is processed in memory for rate limiting and short-code brute-force
              protection. Hosting providers may maintain standard infrastructure logs.
            </li>
          </ul>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">2. Who Can See Your Location</h2>
          <p>
            Everyone who joins the same trip room — including view-only members — can see active
            participants on the map. The live viewer count is always shown transparently in the
            room header. Anyone holding the invite link or 6-character join code can join until the
            trip ends, so share invites only with people you trust. The trip organiser can remove
            any member at any time, which immediately erases that member&apos;s live position and
            rotates the room&apos;s invite link and join code.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">3. How Long We Keep Data</h2>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <strong className="text-slate-100">Kill Room, Complete Trip, or Expiry:</strong>{" "}
              immediately deletes all active live locations, Road Flares, guide pins, and room
              metadata from the live database, revokes all invite links, and disconnects connected
              devices.
            </li>
            <li>
              <strong className="text-slate-100">Free hosting sleep &amp; expiry timing:</strong>{" "}
              DekhoRasta&apos;s API currently runs on a free hosting tier (Render Free) that sleeps
              after roughly 15 minutes without traffic and can take up to a minute to wake. While
              the server is asleep, automated expiry cleanup pauses, so expired trip deletion can be
              delayed until the server next wakes up. Triggering{" "}
              <strong className="text-slate-100">Kill Room</strong> or{" "}
              <strong className="text-slate-100">Complete Trip</strong> wakes the server and erases
              active live location data immediately.
            </li>
            <li>
              <strong className="text-slate-100">24-hour tombstone cleanup:</strong> a scrubbed
              room status record (with zero coordinates, names, or titles) is retained for 24 hours
              so late invite clicks show an honest &ldquo;Trip ended&rdquo; notice, after which the
              record is permanently hard-deleted.
            </li>
            <li>
              <strong className="text-slate-100">Logs &amp; database backups:</strong> DekhoRasta
              application logs are strictly redacted so raw GPS coordinates, invite tokens, short
              codes, push keys, and session tokens are never written to logs. Verified retention on
              our current free-tier hosting stack:
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-slate-300">
                <li>
                  <strong className="text-slate-100">Supabase Free (PostgreSQL/PostGIS):</strong>{" "}
                  no automatic daily database backups on the current Free plan; platform
                  database/API logs are retained for <strong className="text-slate-100">1 day (24 hours)</strong>.
                </li>
                <li>
                  <strong className="text-slate-100">Render Free (API):</strong> platform service
                  logs are retained for <strong className="text-slate-100">7 days</strong>.
                </li>
                <li>
                  <strong className="text-slate-100">Vercel Hobby (Web):</strong> runtime logs are
                  retained for <strong className="text-slate-100">1 hour</strong>.
                </li>
              </ul>
            </li>
          </ul>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">
            4. Foreground Browser GPS Limitations
          </h2>
          <p>
            DekhoRasta&apos;s web app uses standard browser Geolocation. Mobile browsers (Android
            Chrome and iOS Safari) pause or throttle GPS updates when your screen locks or when you
            switch to another app. Web sharing is designed for mounted-phone, passenger, or
            split-screen foreground use — never rely on a web browser tab for locked-screen or
            pocket-safe personal safety tracking.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">5. Third-Party Services</h2>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <strong className="text-slate-100">Map tiles:</strong> vector map tiles load from our
              configured tile provider (OpenFreeMap / OpenStreetMap data by default), which
              receives your IP address and the map tiles your device requests.
            </li>
            <li>
              <strong className="text-slate-100">Hosting:</strong> web interface on Vercel,
              realtime API on Render (Singapore), and PostgreSQL/PostGIS database on Supabase
              (Singapore).
            </li>
          </ul>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">6. Your Controls</h2>
          <p>
            You can tap <strong className="text-slate-100">Stop Sharing Location</strong> at any
            time to clear your map marker immediately, tap{" "}
            <strong className="text-slate-100">Leave Trip</strong> to erase your live position and
            exit the room, or ask the organiser to{" "}
            <strong className="text-slate-100">Kill Room</strong> to wipe the entire session for
            everyone.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">7. Terms of Use</h2>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <strong className="text-slate-100">Consensual use only:</strong> only share your own
              location, and only with people who know you are sharing it. Never use DekhoRasta to
              track or monitor anyone secretly.
            </li>
            <li>
              <strong className="text-slate-100">Not an emergency service:</strong> DekhoRasta is
              not certified emergency dispatch. In an emergency in Pakistan, dial{" "}
              <strong className="text-slate-100">15</strong> (Police),{" "}
              <strong className="text-slate-100">1122</strong> (Rescue), or{" "}
              <strong className="text-slate-100">130</strong> (Motorway Police) directly.
            </li>
            <li>
              <strong className="text-slate-100">Road safety:</strong> do not hold or operate your
              phone by hand while driving. Mount your phone safely or let a passenger manage the
              map and flares.
            </li>
            <li>
              <strong className="text-slate-100">No warranty:</strong> GPS positions and direct
              distance estimates can be delayed, inaccurate, or unavailable due to cellular coverage
              or device settings. The service is provided &ldquo;as is&rdquo; with no guarantee of
              uninterrupted availability.
            </li>
            <li>
              <strong className="text-slate-100">Age requirement:</strong> you must be 18 or older,
              or have a parent or guardian&apos;s permission to use DekhoRasta.
            </li>
          </ul>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-50">8. Privacy Contact</h2>
          <p>
            For privacy questions, abuse reports, or data-removal requests, reach our privacy and
            data-removal contact channel at{" "}
            <span className="font-mono font-semibold text-emerald-300">dekhorasta@support</span>.
          </p>
        </section>
      </article>

      <footer className="border-t border-slate-800 pt-4 text-center text-xs text-slate-400">
        <Link href="/" className="font-medium text-emerald-400 hover:text-emerald-300">
          ← Return to DekhoRasta
        </Link>
      </footer>
    </main>
  );
}
