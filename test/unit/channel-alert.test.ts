import { describe, expect, it } from "vitest";

import { asksBeforeAlerting, channelAlertSentence } from "../../src/web/channel-alert";

const others = (count: number) => ({
  otherMemberIds: Array.from({ length: count }, (_, index) => `usr_${index}`),
});
const online = (...ids: string[]) => (userId: string) => ids.includes(userId);

describe("asking before a Channel-wide Mention", () => {
  it("asks from six members on, or when the members are not known", () => {
    expect(asksBeforeAlerting(others(4))).toBe(false);
    expect(asksBeforeAlerting(others(5))).toBe(true);
    expect(asksBeforeAlerting({ otherMemberIds: null })).toBe(true);
  });

  it("says how many people it alerts", () => {
    expect(channelAlertSentence("channel", others(14), online())).toBe("This alerts 14 people.");
    expect(channelAlertSentence("here", others(14), online("usr_1", "usr_2", "usr_other"))).toBe("This alerts 2 people.");
    expect(channelAlertSentence("here", others(14), online("usr_1"))).toBe("This alerts 1 person.");
    expect(channelAlertSentence("here", others(14), online())).toBe("Nobody else is online, so this alerts nobody.");
    expect(channelAlertSentence("channel", { otherMemberIds: null }, online())).toBe("This alerts everyone in the channel.");
  });
});
