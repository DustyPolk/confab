/** The ends that "Pause notifications" offers, in the time zone of the device. */
import { morningIn, timeOfDayText } from "./reminder-times";

export interface PauseChoice {
  label: string;
  until: Date;
}

export function pauseChoices(now: Date): PauseChoice[] {
  const inMinutes = (minutes: number): Date => new Date(now.getTime() + minutes * 60_000);
  const tomorrow = morningIn(1, now);
  return [
    { label: "For 30 minutes", until: inMinutes(30) },
    { label: "For 1 hour", until: inMinutes(60) },
    { label: "For 2 hours", until: inMinutes(120) },
    { label: `Until tomorrow at ${timeOfDayText(tomorrow)}`, until: tomorrow },
  ];
}
