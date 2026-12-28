import { io, type Socket } from "socket.io-client";

const TERMINAL_SOCKET_ERRORS = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "PARTICIPANT_REMOVED",
  "TRIP_ENDED",
]);

export function getSocketBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_SOCKET_URL ?? "http://localhost:4000")
    .trim()
    .replace(/\/+$/, "");
}

export function isTerminalSocketError(message: string): boolean {
  return TERMINAL_SOCKET_ERRORS.has(message);
}

export function createTripSocket(params: { roomId: string; token: string }): Socket {
  return io(getSocketBaseUrl(), {
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 10_000,
    auth: {
      token: params.token,
      roomId: params.roomId,
    },
  });
}
