import type { LobbyCommand, LobbyView } from "../royale/lobby";
import { collectionMs } from "../royale/lobby";
import { planRoster, pool, type Entry, type Party } from "../royale/roster";

interface Request extends Party {
  requestId: string;
  revision: number;
}
interface Group {
  members: string[];
  mode: Entry;
  revision: number;
  ready: Set<string>;
  request?: Request;
  reason?: string;
}

/** One collection window per prepared match. The caller serializes changes with manager reservations. */
export function lobby() {
  const groups = new Map<string, Group>();
  const invitations = new Map<string, Group>();
  const queue: Request[] = [];
  let revision = 0;
  let deadline = 0;
  function add(id: string) {
    const group: Group = { members: [id], mode: "solo", ready: new Set(), revision: ++revision };
    groups.set(id, group);
    return group;
  }
  function reset(group: Group, reason?: string) {
    if (group.request) {
      queue.splice(queue.indexOf(group.request), 1);
      delete group.request;
      if (!queue.length) deadline = 0;
    }
    group.ready.clear();
    for (const member of group.members) invitations.delete(member);
    group.revision = ++revision;
    group.reason = reason;
    for (const [id, owner] of invitations) if (owner === group) invitations.delete(id);
  }
  function change(id: string, command: LobbyCommand, now: number) {
    const group = groups.get(id)!;
    const leader = group.members[0] === id;
    if ("revision" in command && command.revision !== group.revision) return "Party changed";
    if (group.request && !["cancel", "leave", "unready", "status"].includes(command.kind))
      return "Already queued";
    switch (command.kind) {
      case "select":
        if (!leader || (group.members.length > 1 && command.mode !== "duos"))
          return "Select Duos for a party";
        reset(group);
        group.mode = command.mode;
        break;
      case "invite": {
        const target = groups.get(command.guest);
        if (
          !target ||
          target === group ||
          target.request ||
          target.members.length !== 1 ||
          group.members.length !== 1 ||
          group.mode !== "duos"
        )
          return "Invitation unavailable";
        invitations.set(command.guest, group);
        break;
      }
      case "accept": {
        const inviter = invitations.get(id);
        if (
          !inviter ||
          inviter.members[0] !== command.leader ||
          inviter.request ||
          group.members.length !== 1
        )
          return "Invitation expired";
        reset(inviter);
        reset(group);
        inviter.members.push(id);
        groups.set(id, inviter);
        break;
      }
      case "leave": {
        reset(group);
        const other = group.members.find((member) => member !== id);
        if (other) add(other);
        add(id);
        break;
      }
      case "ready":
        group.ready.add(id);
        delete group.reason;
        break;
      case "unready":
        if (group.request) reset(group, "Readiness changed");
        else group.ready.delete(id);
        break;
      case "cancel":
        reset(group, "Queue cancelled");
        break;
      case "queue": {
        if (!leader || group.ready.size !== group.members.length) return "Waiting for the party";
        const request = {
          members: [...group.members],
          mode: group.mode,
          revision: group.revision,
          requestId: "entry-" + group.revision,
        };
        if (queue.length && (now >= deadline || pool(queue[0]!.mode) !== pool(group.mode)))
          return "Match unavailable";
        if (planRoster(group.mode, [...queue, request]).deferred.length)
          return "Waiting for the next match";
        if (!queue.length) deadline = now + collectionMs;
        queue.push(request);
        group.request = request;
        break;
      }
      case "status":
        break;
    }
    return undefined;
  }
  function view(id: string, now: number): LobbyView {
    const group = groups.get(id)!;
    return {
      playerId: id,
      leader: group.members[0]!,
      members: [...group.members],
      mode: group.mode,
      revision: group.revision,
      ready: [...group.ready],
      invitation: invitations.get(id)?.members[0],
      requestId: group.request?.requestId,
      seconds: Math.max(0, Math.ceil((deadline - now) / 1000)),
      reason: group.reason,
    };
  }
  return {
    add,
    view,
    change,
    queue: () => queue as readonly Request[],
    deadline: () => deadline,
    request: (id: string) => groups.get(id)?.request,
    reject(id: string, reason: string) {
      const group = groups.get(id);
      if (group?.request) reset(group, reason);
    },
  };
}
