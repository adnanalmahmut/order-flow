# Production host bootstrap

Start with a supported Ubuntu Server 24.04 LTS host and working provider console
access. Use one app host for Caddy, the API, the worker, and the two Redis
services. Put PostgreSQL on a private endpoint. A small deployment can keep
PostgreSQL on the same host using the private database Compose network and a
persistent volume. A single host shares one failure domain. Keep encrypted
backups off-host and test restoration before relying on that layout.

## Operator and deployment access

From the provider console, install the operator's Ed25519 public key. The
example uses a dedicated operator who can administer the host with `sudo`.

```sh
id -u orderflow-ops >/dev/null 2>&1 || \
  sudo useradd --create-home --shell /bin/bash --groups sudo orderflow-ops
sudo install -d -m 0700 -o orderflow-ops -g orderflow-ops /home/orderflow-ops/.ssh
sudo install -m 0600 -o orderflow-ops -g orderflow-ops \
  ./orderflow-ops.pub /home/orderflow-ops/.ssh/authorized_keys
sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Set an operator password interactively with `sudo passwd orderflow-ops` at
the console if required by the host's `sudo` policy. From the operator
workstation, collect the candidate host key and
compare every fingerprint to the one read over the trusted provider console.

```sh
: "${ORDERFLOW_SSH_HOST:?Set the SSH hostname}"
ORDERFLOW_HOST_KEYS=$(mktemp)
ssh-keyscan -t ed25519 "$ORDERFLOW_SSH_HOST" > "$ORDERFLOW_HOST_KEYS"
ssh-keygen -lf "$ORDERFLOW_HOST_KEYS"
```

After verifying the match, store that host's key in a dedicated known-hosts
file. Use the same verification process for the deployment runner.

```sh
install -d -m 0700 "$HOME/.ssh"
install -m 0600 "$ORDERFLOW_HOST_KEYS" "$HOME/.ssh/orderflow_known_hosts"
unlink "$ORDERFLOW_HOST_KEYS"
ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$HOME/.ssh/orderflow_known_hosts" \
  "orderflow-ops@$ORDERFLOW_SSH_HOST"
```

Keep the console open until a second operator session can log in and use
`sudo`. On the host, require public-key authentication and disable remote root
login. Verify effective settings before reloading SSH. [Ubuntu OpenSSH setup](https://ubuntu.com/server/docs/how-to/security/openssh-server/)

```sh
sudo tee /etc/ssh/sshd_config.d/00-orderflow.conf >/dev/null <<'EOF'
PermitRootLogin no
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
EOF
sudo sshd -t
sudo sshd -T | grep -E '^(permitrootlogin|pubkeyauthentication|passwordauthentication|kbdinteractiveauthentication|authenticationmethods) '
```

Once the syntax and effective settings are correct, run
`sudo systemctl reload ssh.service` and verify a fresh operator login.

Reserve an unprivileged `orderflow-deploy` account for deployment automation. Keep it out
of `sudo` and `docker`, and keep its SSH key uninstalled until a root-owned
forced command is ready. Configure `AuthorizedKeysFile` for that user to point
to a root-managed path outside its home. Install a separate CI public key there
with `restrict,command="/path/to/approved-deploy-wrapper"`. Use a dedicated
source CIDR restriction where the runner has stable egress.
The wrapper must validate the request, use fixed root-owned paths and permit
only the deployment action. Treat `SSH_ORIGINAL_COMMAND` as untrusted input.
Verify the key cannot obtain a shell or forward connections. Docker socket and
`docker` group access grant root-equivalent privileges. Run manual Docker
operations through the operator's `sudo`. [OpenSSH key restrictions](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT) · [Docker Linux post-installation](https://docs.docker.com/engine/install/linux-postinstall/)

```sh
id -u orderflow-deploy >/dev/null 2>&1 || \
  sudo useradd --create-home --shell /bin/bash orderflow-deploy
sudo install -d -m 0755 -o root -g root /srv/orderflow
sudo install -d -m 0700 -o root -g root /etc/orderflow/secrets
```

Store the deployment assets under `/srv/orderflow` and the protected runtime
environment files under `/etc/orderflow`. Use root-owned `0600` credential files
unless a container needs direct access. The Redis file ownership is specified
in the [topology guide](topology.md). Keep all files consumed by the privileged
wrapper writable only by root.

## Firewall and private database path

At the provider firewall or upstream gateway, allow public TCP 80 and 443
for Caddy and restrict TCP 22 to your management CIDR. Apply the same policy
for every public IPv4 and IPv6 address. Allow deployment SSH only over the
approved management path. Keep PostgreSQL, Redis, the API port, telemetry
receivers, and the Docker daemon off public interfaces. Configure the host
firewall before starting any containers. [Ubuntu firewall guide](https://ubuntu.com/server/docs/how-to/security/firewalls/)

```sh
: "${ORDERFLOW_ADMIN_CIDR:?Set the management IPv4 or IPv6 CIDR}"
sudo apt-get update
sudo apt-get install -y ufw
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow proto tcp from "$ORDERFLOW_ADMIN_CIDR" to any port 22
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
```

Repeat the SSH rule for each approved management CIDR and review any existing
broader SSH rules before enabling UFW. Docker-published ports can bypass UFW's
host input rules. The Compose configuration must publish only Caddy's ports.
After deployment, check reachability from outside the private network and
inspect published mappings. [Docker packet filtering](https://docs.docker.com/engine/network/packet-filtering-firewalls/)

```sh
sudo docker ps --format '{{.Names}} {{.Ports}}'
```

For a separate database host, choose one encrypted path and confirm it from
the deployed application's network before serving traffic.

- **Managed private networking.** Use the provider's private DNS endpoint and
  allow TCP 5432 on the database firewall from the app host or its private
  security group. Require PostgreSQL TLS with the provider CA and hostname
  verification (`sslmode=verify-full`). Validate the certificate and an
  authenticated database query from the app network. [PostgreSQL TLS verification](https://www.postgresql.org/docs/current/libpq-ssl.html)
- **WireGuard.** Install `wireguard-tools` on both hosts. Exchange peer public
  keys over a trusted channel and store each host's configuration in a
  root-owned `0600` `/etc/wireguard/wg-orderflow.conf`. Use nonoverlapping tunnel
  addresses. Set the peer's `PublicKey` and restrict `AllowedIPs` to its tunnel
  address (`/32` for IPv4 or `/128` for IPv6). On the app host, set the database
  peer's `Endpoint` to the reachable WireGuard address and UDP port. Set that
  port as the DB host's `ListenPort`. Admit the UDP port only from the app's
  egress address and allow TCP 5432 on `wg-orderflow` from the app tunnel
  address. Bind PostgreSQL to its private listener. Enable the tunnel on both
  hosts, trigger a database connection, and verify the route uses
  `wg-orderflow` with a recent handshake and traffic in both directions.
  [Ubuntu WireGuard operations](https://ubuntu.com/server/docs/how-to/wireguard-vpn/common-tasks/)

  ```sh
  sudo systemctl enable --now wg-quick@wg-orderflow
  # Run the route check on the app host with the DB tunnel address.
  ip route get "${ORDERFLOW_DB_TUNNEL_IP:?Set the database tunnel address}"
  sudo wg show wg-orderflow latest-handshakes
  sudo wg show wg-orderflow transfer
  ```

See [database provisioning](database.md) for database roles, connection
settings, and backup operation.

## Docker Engine and host maintenance

Use a fresh host without conflicting distro Docker packages. Install Docker
Engine and the Compose plugin from the scoped, signed Docker apt repository.
[Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/)

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl unattended-upgrades
sudo install -d -m 0755 /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod 0644 /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: noble
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker.service containerd.service
sudo docker version
sudo docker compose version
```

Merge these logging settings into `/etc/docker/daemon.json` before creating
containers. Apply the default on a new host or during a maintenance window.
Existing containers pick up the default when recreated. [Docker local logging driver](https://docs.docker.com/engine/logging/drivers/local/)

```json
{
  "log-driver": "local",
  "log-opts": { "max-size": "20m", "max-file": "5" }
}
```

```sh
sudo dockerd --validate --config-file /etc/docker/daemon.json && \
  sudo systemctl restart docker.service
sudo docker info --format '{{.LoggingDriver}}'
```

Enable Ubuntu security updates and check the update timers. Schedule required
reboots and updates for Docker's third-party apt origin separately. Use the
host's configured NTP service and verify the system clock is synchronized.
[Ubuntu automatic updates](https://ubuntu.com/server/docs/how-to/software/automatic-updates/) · [Ubuntu time sync](https://ubuntu.com/server/docs/how-to/networking/timedatectl-and-timesyncd/)

```sh
sudo tee /etc/apt/apt.conf.d/20auto-upgrades >/dev/null <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
sudo systemctl enable --now apt-daily.timer apt-daily-upgrade.timer
systemctl list-timers apt-daily.timer apt-daily-upgrade.timer
sudo timedatectl set-ntp true
timedatectl status
df -h
df -ih
sudo docker system df
```

Monitor disk blocks and inodes on the filesystems holding Docker, containerd,
PostgreSQL, and host journals. Leave room for concurrent deployment images,
log growth, and local backup staging. Retain the images needed for rollback
and keep persistent data and off-host backups outside image cleanup.
