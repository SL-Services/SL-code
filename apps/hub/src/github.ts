export interface GithubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
}

export interface GithubOrgMember {
  readonly id: number;
  readonly login: string;
  readonly role: "admin" | "member";
}

/** What the Hub needs from GitHub. Tests inject a fake; prod uses `githubApi`. */
export interface GithubApi {
  readonly user: (token: string) => Promise<GithubUser | null>;
  /** The caller's own role in the org, or null when not an active member. */
  readonly membership: (token: string, org: string) => Promise<"admin" | "member" | null>;
  readonly orgMembers: (token: string, org: string) => Promise<ReadonlyArray<GithubOrgMember>>;
}

const get = (token: string, path: string) =>
  fetch(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "sl-code-hub",
    },
  });

async function listAll(token: string, path: string): Promise<Array<{ id: number; login: string }>> {
  const all: Array<{ id: number; login: string }> = [];
  for (let page = 1; ; page++) {
    const res = await get(
      token,
      `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    );
    if (!res.ok) throw new Error(`GitHub ${path} failed: ${res.status}`);
    const rows = (await res.json()) as Array<{ id: number; login: string }>;
    all.push(...rows);
    if (rows.length < 100) return all;
  }
}

export const githubApi: GithubApi = {
  async user(token) {
    const res = await get(token, "/user");
    return res.ok ? ((await res.json()) as GithubUser) : null;
  },
  async membership(token, org) {
    const res = await get(token, `/user/memberships/orgs/${encodeURIComponent(org)}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { state: string; role: "admin" | "member" };
    return body.state === "active" ? body.role : null;
  },
  async orgMembers(token, org) {
    const base = `/orgs/${encodeURIComponent(org)}/members`;
    const admins = new Set((await listAll(token, `${base}?role=admin`)).map((m) => m.id));
    return (await listAll(token, base)).map((m) => ({
      id: m.id,
      login: m.login,
      role: admins.has(m.id) ? "admin" : "member",
    }));
  },
};
