# labgate

One command from a Mac to the lab clusters. `lg` brings up the campus VPN, opens a shared SSH connection, and runs Slurm jobs on HiPerGator, Newton, or Eustis. It also carries the lab's serving and training launch profiles, so one tool plans, checks, and submits a job.

```bash
curl -fsSL https://raw.githubusercontent.com/avinashreddydev/labgate/main/install.sh | bash
```

The installer needs Node.js 20 or newer. It verifies a SHA-256 checksum, puts the program in `~/.labgate`, and adds the `lg` command to `~/.local/bin`, with `labgate` as a longer alias.

## Quick start

```bash
lg setup            # save your cluster login names
lg doctor           # offline check of VPN clients, SSH, and config
lg up hpg           # UF eduVPN, then SSH to HiPerGator
lg jobs hpg         # squeue --me
lg down hpg         # close SSH and disconnect the VPN
```

| Cluster | VPN | Client labgate drives |
| --- | --- | --- |
| `hpg` | UF eduVPN | [eduVPN for macOS](https://www.eduvpn.org/client-apps/) |
| `newton`, `eustis` | UCF VPN at `secure.vpn.ucf.edu` | [Cisco Secure Client](https://secure.vpn.ucf.edu/) |

If `~/.ssh/config` already has a `Host hpg` or `Host newton` alias, labgate uses it and `setup` can be skipped for that cluster.

## What the VPN step does

Both campuses sign in through browser SSO and MFA, so labgate drives the official client and never stores or types a password.

- **UF**: asks macOS to start the eduVPN service. Current eduVPN builds only accept starts from their own app, so labgate then opens the app and you switch the connection on. When the stored authorization has ended, the app sends you to the browser first. `lg doctor` shows that date.
- **UCF**: opens Cisco Secure Client. You press Connect and complete UCF sign-in and MFA.

In both cases labgate waits until the tunnel is up (five minutes by default, `--timeout` to change), checks that the login node answers on port 22, and opens one SSH connection that later commands reuse for eight hours. Cluster password and Duo prompts happen once.

`lg vpn uf|ucf up|down|status` drives a VPN on its own. Add `--dry-run` to any command to print what it would run.

## Saved SSH password

Key-based SSH is the best option where the cluster allows it. If a cluster asks for your password on every connection, `lg` can answer that prompt for you:

```bash
lg password set newton       # typed once at a hidden prompt, stored in the macOS login Keychain
lg up newton                 # the SSH password prompt is now answered automatically
lg password clear newton
```

The password is stored only in the Keychain. Duo and other prompts still reach your terminal, and `lg` makes a single attempt per connection so an outdated password cannot lock the account. This covers the cluster SSH login only. The campus VPN sign-in stays in the VPN client because it uses browser SSO and MFA.

## Jobs

```bash
lg submit hpg train.sbatch --chdir /blue/GROUP/USER/run-01 -- --account GROUP --time=4:00:00
lg logs hpg 4812345 -f
lg cancel hpg 4812345
lg ssh hpg slurmInfo -g GROUP
```

`submit` pipes a local script to `sbatch` on the cluster. Use `--remote` when the script already lives there. Arguments after `--` go to `sbatch`.

### Launch profiles

`lg recipe` holds the lab's serving and training profiles and renders the launch command for each. Planning runs on the Mac. `--check` verifies the staged inputs on the cluster, and `--submit` runs the `sbatch` line there after you confirm.

```bash
lg recipe list
lg recipe show capybara-grpo-tp4
lg recipe plan-serve capybara-serve-tp1 --model /blue/GROUP/models/capybara --image /blue/GROUP/sglang.sif --check --shell
lg recipe plan-train capybara-sft-tp2 --submit \
  --model /blue/GROUP/models/capybara-bf16 --dataset /blue/GROUP/USER/data --output /blue/GROUP/USER/run-01 \
  --image /blue/GROUP/slime.sif --slime-source /blue/GROUP/slime-trainer --account GROUP --walltime 4:00:00
```

Paths are absolute paths on the cluster. The cluster defaults to `hpg`; name another one right after `recipe`. A `plan-serve` command is meant to run inside a GPU allocation you already hold.

Training jobs run the lab's `training/capybara/native.sbatch`, so tell `lg` where that code lives on the cluster with `lg config set hpg.codeDir /path/on/cluster` or `--dir`. The checks need any Python 3 on the cluster. If it is not on the default path, set a prelude such as `lg config set hpg.prelude "module load python"`.

## Settings

`lg config` prints the settings stored in `~/.config/labgate/config.json`. Each cluster has `user`, `host`, `vpn`, `codeDir`, `python`, and `prelude`.

```bash
lg config set hpg.user YOUR_HPG_USERNAME
lg config set newton.user YOUR_UCF_NID
```

## Development

```bash
npm install
npm run check        # typecheck, tests, and build dist/
```

`dist/` holds what the installer downloads: `labgate.mjs`, `labgate.mjs.sha256`, and `install.sh`. To try the installer against a local build:

```bash
LABGATE_BASE_URL="file://$PWD/dist" bash install.sh
```

### Publishing

The installer reads `dist/` from the `main` branch of `avinashreddydev/labgate`, so a release is: run `npm run check`, commit the refreshed `dist/`, and push. `lg update` then picks it up.

The `curl | bash` line works for anyone who can read the repository, so the repository must be public, or you set another host through `LABGATE_BASE_URL`.
