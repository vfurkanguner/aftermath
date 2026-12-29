import { HETZNER_API } from "../src/cloud/hetzner.js";

/*
 * Hetzner Cloud's API in memory (the subset the adapter uses), shaped after its OpenAPI spec:
 * volumes, primary IPs, servers, snapshot images, and actions that run once then succeed. Server
 * types can be made unavailable per location; any request can be made to fail on demand. Nothing
 * reaches the network: any other URL is an error.
 */

interface Server {
  id: number;
  name: string;
  status: "running" | "off";
  server_type: string;
  location: string;
  labels: Record<string, string>;
  user_data: string;
  firewalls: number[];
  volumes: number[];
  public_net: { ipv4: { id: number; ip: string } | null };
  /** Whether it was ever turned on: `user_data` runs then, and never again. */
  booted: boolean;
}
interface Volume {
  id: number;
  name: string;
  size: number;
  location: string;
  labels: Record<string, string>;
  server: number | null;
  assignee: { id: number; type: "server" } | null;
}
interface PrimaryIp {
  id: number;
  ip: string;
  location: string;
  labels: Record<string, string>;
  auto_delete: boolean;
  assignee_id: number | null;
}
interface Image {
  id: number;
  type: "snapshot";
  labels: Record<string, string>;
  server: number;
}

export const TOKEN = "hz-test-token-0123456789";

export const fakeHetzner = () => {
  let nextId = 100;
  const servers = new Map<number, Server>();
  const volumes = new Map<number, Volume>();
  const ips = new Map<number, PrimaryIp>();
  const images = new Map<number, Image>();
  const firewalls = new Map<number, { id: number; name: string; rules: { port?: string }[] }>();
  /** Types no location has any more. */
  const retired = new Set<string>();
  const actions = new Map<number, { polls: number; error?: { code: string; message: string } }>();
  /** `type@location` pairs that are sold out. */
  const unavailable = new Set<string>();
  /** One-shot failures: `METHOD path-prefix` → error code (and status). */
  const failNext: { method: string; path: string; status: number; code: string }[] = [];
  /** How many servers the account may have. */
  const limits = { servers: Number.POSITIVE_INFINITY };
  const requests: { method: string; path: string; body: unknown }[] = [];

  const action = (error?: { code: string; message: string }) => {
    const id = nextId++;
    actions.set(id, { polls: 0, ...(error === undefined ? {} : { error }) });
    return { id, status: "running" as const, error: null };
  };
  const err = (status: number, code: string, message = code) => Response.json({ error: { code, message, details: {} } }, { status });
  const matches = (labels: Record<string, string>, query: URLSearchParams) => {
    const sel = query.get("label_selector");
    if (sel === null) return true;
    // Comma-separated terms, all must hold: `key` (present) or `key==value`.
    return sel.split(",").every((term) => {
      if (!term.includes("==")) return labels[term] !== undefined;
      const [k, v] = term.split("==");
      return labels[k!] === v;
    });
  };
  /** Hetzner's rules: a label value begins and ends with a letter or digit (63 at most); a server name is a hostname label. */
  const LABEL_VALUE = /^(?:[a-zA-Z0-9](?:[-_.a-zA-Z0-9]{0,61}[a-zA-Z0-9])?)?$/;
  const SERVER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const badLabels = (labels: unknown): boolean =>
    typeof labels === "object" && labels !== null && Object.values(labels).some((v) => typeof v !== "string" || !LABEL_VALUE.test(v));

  const handle = async (method: string, path: string, query: URLSearchParams, body: Record<string, unknown>): Promise<Response> => {
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/actions\/(\d+)$/.exec(path))) {
      const a = actions.get(Number(m[1]));
      if (a === undefined) return err(404, "not_found");
      a.polls += 1;
      return Response.json({ action: { id: Number(m[1]), status: a.error ? "error" : "success", error: a.error ?? null } });
    }
    if (method === "GET" && path === "/volumes") return Response.json({ volumes: [...volumes.values()].filter((v) => matches(v.labels, query)) });
    if (method === "GET" && path === "/servers") return Response.json({ servers: [...servers.values()].filter((s) => matches(s.labels, query)) });
    if (method === "GET" && path === "/primary_ips") return Response.json({ primary_ips: [...ips.values()].filter((p) => matches(p.labels, query)) });
    if (method === "GET" && path === "/images") return Response.json({ images: [...images.values()].filter((i) => matches(i.labels, query) && (query.get("type") ?? "snapshot") === i.type) });
    if (method === "GET" && (m = /^\/servers\/(\d+)$/.exec(path))) {
      const s = servers.get(Number(m[1]));
      return s === undefined ? err(404, "not_found") : Response.json({ server: s });
    }
    if (method === "GET" && path === "/firewalls") return Response.json({ firewalls: [...firewalls.values()].filter((f) => f.name === query.get("name")) });
    if (method === "POST" && path === "/firewalls") {
      if ([...firewalls.values()].some((f) => f.name === body.name)) return err(409, "uniqueness_error");
      const f = { id: nextId++, name: String(body.name), rules: body.rules as { port?: string }[] };
      firewalls.set(f.id, f);
      return Response.json({ firewall: f, actions: [] }, { status: 201 });
    }
    if (method === "POST" && path === "/volumes") {
      if (badLabels(body.labels)) return err(422, "invalid_input", "label values must begin and end with an alphanumeric character");
      if ([...volumes.values()].some((v) => v.name === body.name)) return err(409, "uniqueness_error");
      const v: Volume = { id: nextId++, name: String(body.name), size: Number(body.size), location: String(body.location), labels: body.labels as Record<string, string>, server: null, assignee: null };
      volumes.set(v.id, v);
      return Response.json({ volume: v, action: action(), next_actions: [] }, { status: 201 });
    }
    if (method === "POST" && path === "/primary_ips") {
      if (badLabels(body.labels)) return err(422, "invalid_input", "label values must begin and end with an alphanumeric character");
      if (body.datacenter !== undefined) return err(422, "invalid_input", "datacenter was removed");
      const p: PrimaryIp = { id: nextId++, ip: `203.0.113.${ips.size + 10}`, location: String(body.location), labels: body.labels as Record<string, string>, auto_delete: body.auto_delete === true, assignee_id: null };
      ips.set(p.id, p);
      return Response.json({ primary_ip: p, action: null }, { status: 201 });
    }
    if (method === "POST" && path === "/servers") {
      if (badLabels(body.labels)) return err(422, "invalid_input", "label values must begin and end with an alphanumeric character");
      if (!SERVER_NAME.test(String(body.name))) return err(422, "invalid_input", "server name must be a valid hostname");
      const type = String(body.server_type);
      const location = String(body.location);
      if (retired.has(type)) return err(422, "invalid_input", "unsupported location for server type");
      if (unavailable.has(`${type}@${location}`)) return err(412, "resource_unavailable", `server type ${type} is not available in ${location}`);
      if (servers.size >= limits.servers) return err(403, "resource_limit_exceeded", "server limit reached");
      const net = body.public_net as { ipv4?: number; enable_ipv4: boolean; enable_ipv6: boolean };
      if (!net.enable_ipv4 && !net.enable_ipv6) return err(422, "invalid_input", "a server needs a network");
      const ip = net.ipv4 === undefined ? undefined : ips.get(net.ipv4);
      if (ip === undefined && net.enable_ipv4) return err(422, "invalid_input", "public_net.ipv4 is required here");
      if (ip !== undefined && ip.assignee_id !== null) return err(422, "primary_ip_assigned");
      const vols = (body.volumes as number[]) ?? [];
      for (const vid of vols) {
        const v = volumes.get(vid);
        if (v === undefined) return err(404, "not_found", "volume not found");
        if (v.location !== location) return err(422, "invalid_input", "volume in another location");
        if (v.server !== null) return err(422, "volume_already_attached");
      }
      const s: Server = {
        id: nextId++,
        name: String(body.name),
        status: body.start_after_create === false ? "off" : "running",
        booted: body.start_after_create !== false,
        server_type: type,
        location,
        labels: body.labels as Record<string, string>,
        user_data: String(body.user_data ?? ""),
        volumes: vols,
        firewalls: ((body.firewalls as { firewall: number }[]) ?? []).map((f) => f.firewall),
        public_net: { ipv4: ip === undefined ? null : { id: ip.id, ip: ip.ip } },
      };
      servers.set(s.id, s);
      if (ip !== undefined) ip.assignee_id = s.id;
      for (const vid of vols) {
        const v = volumes.get(vid)!;
        v.server = s.id;
        v.assignee = { id: s.id, type: "server" };
      }
      return Response.json({ server: s, action: action(), next_actions: [], root_password: null }, { status: 201 });
    }
    if (method === "PUT" && (m = /^\/servers\/(\d+)$/.exec(path))) {
      const s = servers.get(Number(m[1]));
      if (s === undefined) return err(404, "not_found");
      if (badLabels(body.labels)) return err(422, "invalid_input");
      if ([...servers.values()].some((o) => o !== s && o.name === body.name)) return err(409, "uniqueness_error");
      Object.assign(s, { name: body.name, labels: body.labels });
      return Response.json({ server: s });
    }
    if (method === "POST" && (m = /^\/servers\/(\d+)\/actions\/poweron$/.exec(path))) {
      const s = servers.get(Number(m[1]));
      if (s === undefined) return err(404, "not_found");
      Object.assign(s, { status: "running", booted: true });
      return Response.json({ action: action() }, { status: 201 });
    }
    if (method === "POST" && (m = /^\/primary_ips\/(\d+)\/actions\/assign$/.exec(path))) {
      const p = ips.get(Number(m[1]));
      const s = servers.get(Number(body.assignee_id));
      if (p === undefined || s === undefined) return err(404, "not_found");
      if (s.status !== "off") return err(422, "server_not_stopped");
      if (p.assignee_id !== null) return err(422, "primary_ip_already_assigned");
      if (s.public_net.ipv4 !== null) return err(422, "server_has_ipv4");
      if (s.location !== p.location) return err(422, "invalid_input", "address in another location");
      p.assignee_id = s.id;
      s.public_net.ipv4 = { id: p.id, ip: p.ip };
      return Response.json({ action: action() }, { status: 201 });
    }
    if (method === "POST" && (m = /^\/volumes\/(\d+)\/actions\/attach$/.exec(path))) {
      const v = volumes.get(Number(m[1]));
      const s = servers.get(Number(body.server));
      if (v === undefined || s === undefined) return err(404, "not_found");
      if (v.server !== null) return err(422, "volume_already_attached");
      if (s.location !== v.location) return err(422, "invalid_input", "volume in another location");
      v.server = s.id;
      v.assignee = { id: s.id, type: "server" };
      s.volumes.push(v.id);
      return Response.json({ action: action() }, { status: 201 });
    }
    if (method === "POST" && (m = /^\/servers\/(\d+)\/actions\/(shutdown|create_image)$/.exec(path))) {
      const s = servers.get(Number(m[1]));
      if (s === undefined) return err(404, "not_found");
      if (m[2] === "shutdown") {
        s.status = "off";
        return Response.json({ action: action() }, { status: 201 });
      }
      const img: Image = { id: nextId++, type: "snapshot", labels: body.labels as Record<string, string>, server: s.id };
      images.set(img.id, img);
      return Response.json({ image: img, action: action() }, { status: 201 });
    }
    if (method === "POST" && (m = /^\/volumes\/(\d+)\/actions\/detach$/.exec(path))) {
      const v = volumes.get(Number(m[1]));
      if (v === undefined) return err(404, "not_found");
      v.server = null;
      v.assignee = null;
      return Response.json({ action: action() }, { status: 201 });
    }
    if (method === "POST" && (m = /^\/primary_ips\/(\d+)\/actions\/unassign$/.exec(path))) {
      const p = ips.get(Number(m[1]));
      if (p === undefined) return err(404, "not_found");
      p.assignee_id = null;
      return Response.json({ action: action() }, { status: 201 });
    }
    if (method === "DELETE" && (m = /^\/servers\/(\d+)$/.exec(path))) {
      const s = servers.get(Number(m[1]));
      if (s === undefined) return err(404, "not_found");
      servers.delete(s.id);
      // Hetzner: volumes and primary IPs are detached, not deleted (auto_delete false).
      for (const v of volumes.values()) if (v.server === s.id) ((v.server = null), (v.assignee = null));
      for (const p of ips.values()) if (p.assignee_id === s.id) (p.auto_delete ? ips.delete(p.id) : (p.assignee_id = null));
      return Response.json({ action: action() });
    }
    if (method === "DELETE" && (m = /^\/volumes\/(\d+)$/.exec(path))) {
      const v = volumes.get(Number(m[1]));
      if (v === undefined) return err(404, "not_found");
      if (v.server !== null) return err(422, "must_be_detached");
      volumes.delete(v.id);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && (m = /^\/primary_ips\/(\d+)$/.exec(path))) {
      const p = ips.get(Number(m[1]));
      if (p === undefined) return err(404, "not_found");
      if (p.assignee_id !== null) return err(422, "must_be_unassigned");
      ips.delete(p.id);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && (m = /^\/images\/(\d+)$/.exec(path))) {
      if (!images.delete(Number(m[1]))) return err(404, "not_found");
      return new Response(null, { status: 204 });
    }
    return err(404, "not_found", `no fake for ${method} ${path}`);
  };

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!`${url.origin}${url.pathname}`.startsWith(HETZNER_API)) throw new Error(`unexpected network request: ${url}`);
    if ((init?.headers as Record<string, string>)?.authorization !== `Bearer ${TOKEN}`) return err(401, "unauthorized");
    const method = init?.method ?? "GET";
    const path = url.pathname.slice(new URL(HETZNER_API).pathname.length);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    requests.push({ method, path, body });
    const i = failNext.findIndex((f) => f.method === method && path.startsWith(f.path));
    if (i >= 0) {
      const [f] = failNext.splice(i, 1);
      return err(f!.status, f!.code);
    }
    return handle(method, path, url.searchParams, body);
  }) as typeof fetch;

  return { fetch: fetchFn, servers, volumes, ips, images, firewalls, retired, unavailable, failNext, limits, requests };
};
