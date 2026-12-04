export interface NativePushStatus {
  configured: boolean;
  project_id: string;
  package_name: string;
  google_services: boolean;
  permission: boolean;
  channel: boolean;
  enabled: boolean;
}

export interface NativeTaskPush {
  relayRequest(input: string): Promise<string>;
  status(): NativePushStatus;
  enable(): void;
  disable(): void;
  retire(): void;
  revocations(): string;
  ackRevoke(api: string, generation: number): void;
  prepare(user: string, backend: string, api: string, revokeTicket: string): Promise<string>;
  peekTap(): string;
  ackTap(raw: string): void;
  openSettings(): void;
  addListener(event: "tap" | "registrationChanged", listener: () => void): { remove(): void };
}

export const taskPush: NativeTaskPush | null = null;

/** Synchronous native retirement precedes deleting credentials or switching API. */
export function retireTaskPush(): void {
  taskPush?.retire();
}
