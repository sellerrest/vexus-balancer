export type Target = {
  id: string;
  address: string;
  weight: number;
  enabled: boolean;
  load_url: string;
  proxy_protocol?: "none" | "v1" | "v2";
};
export type Backend = {
  id: string;
  name: string;
  algorithm: string;
  hash_ttl: number;
  targets: Target[];
};
export type Route = {
  sni: string;
  path: string;
  headers: Record<string, string>;
  backend_id: string;
  scheme: "http" | "https";
  alpn: "auto" | "h1" | "h2";
  tls_verify: boolean;
  tls_server_name: string;
};
export type Listener = {
  id: string;
  name: string;
  bind: string;
  mode: string;
  protocol: string;
  tls: boolean;
  alpn: string[];
  cert_location: string;
  cert_file: string;
  key_file: string;
  routes: Route[];
};
export type Core = { id: string; name: string; listeners: Listener[] };
export type TargetStatus = {
  bytes_in?: number;
  bytes_out?: number;
  backend_id: string;
  target_id: string;
  address: string;
  active?: number;
  total?: number;
  healthy: boolean;
  probed: boolean;
  ping_ms: number;
  load: number;
  load_valid: boolean;
};
export type Status = {
  online?: boolean;
  checked_at?: number;
  error?: string;
  sync_error?: string;
  revision?: string;
  desired_revision?: string;
  latency_ms?: number;
  uptime?: number;
  active?: number;
  total?: number;
  bytes_in?: number;
  bytes_out?: number;
  errors?: number;
  listeners?: number;
  memory?: number;
  targets?: Record<string, TargetStatus>;
};
export type Node = {
  id: string;
  name: string;
  address: string;
  port: number;
  api_key: string;
  certificate: string;
  core_id: string;
  interval: number;
  timeout: number;
  enabled: boolean;
  status?: Status;
};
export type State = {
  auth: { id: string; username: string; role: "owner" | "tenant" };
  access: ChannelAccess[];
  nodes: Node[];
  cores: Core[];
  backends: Backend[];
  system: {
    cpu: number;
    cores: number;
    ram_used: number;
    ram_total: number;
    disk_used: number;
    disk_total: number;
    uptime: number;
  } | null;
  events: { id: number; ts: number; text: string; level: string }[];
};
export type ChannelPolicy = {
  allowed_sni: string[];
  allow_no_sni: boolean;
  headers: { name: string; values: string[]; any_value: boolean }[];
  require_header: boolean;
  allowed_alpn: string[];
  allowed_schemes: string[];
  algorithms: string[];
  max_routes: number;
  max_targets: number;
  allow_insecure_tls: boolean;
  allow_proxy_protocol: boolean;
  allow_private_targets: boolean;
};
export type ChannelAccess = {
  node_id: string;
  listener_id: string;
  user_id: string;
  generation: string;
  policy: ChannelPolicy;
  revision?: string;
};
export type TenantUser = {
  id: string;
  username: string;
  enabled: boolean;
  created_at: number;
};
export type Sample = {
  ts: number;
  node_id: string;
  online: boolean;
  bytes_in?: number;
  bytes_out?: number;
  active?: number;
  total?: number;
  latency_ms?: number;
};
