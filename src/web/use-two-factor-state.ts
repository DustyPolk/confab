import type { RealtimeEvent } from "../shared/realtime";
import type { TwoFactorState } from "../shared/two-factor";
import { fetchTwoFactorState } from "./api";
import { useLiveResource, type LiveResource } from "./use-live-resource";

const unchanged = (state: TwoFactorState): TwoFactorState => state;
const needsRefresh = (event: RealtimeEvent): boolean => event.type === "two-factor.updated";
const onAccessLost = async (): Promise<void> => {};

/** Whether two-factor sign-in is on, and what this device has to tell the Member, kept live. */
export function useTwoFactorState(onSignedOut: () => void): LiveResource<TwoFactorState> {
  return useLiveResource(
    fetchTwoFactorState,
    unchanged,
    { onSignedOut, onAccessLost },
    { keepContent: true, needsRefresh },
  );
}
