-- A cloud host's public Noise key, as the host itself reports it with its control token. With it the
-- account directory lists the host, so the owner's (or the team's) Macs and phones can connect to it.
ALTER TABLE cloud_hosts ADD COLUMN noise_pub TEXT;
