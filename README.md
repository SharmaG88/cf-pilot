# CF Pilot (`SharmaG88.cf-pilot`)

Custom competitive programming extension for **Antigravity IDE** & **VS Code**, tailored for Codeforces rating-folder workflows (`800/`, `900/`, ..., `Unrated/`) and multi-device sync.

## Features

- **One-Click Problem Import:** Listens for [Competitive Companion](https://github.com/jmerle/competitive-companion) on port `27121` to import single problems or whole contests with sample tests.
- **Local Judge (`Ctrl+Alt+R`):** Runs C++, C, Python, Java, Rust, Go, and JavaScript solutions locally with `AC`, `WA`, `TLE`, `RE`, and compile error reporting.
- **Built-in Codeforces Rating Organizer:** Automatically organizes Accepted Codeforces solutions for handle `Baku_13` (`cpPilot.codeforces.handle`) into `800/`, `900/`, `1000/`, ..., `Unrated/` folders—no external PowerShell watcher needed on other devices. Also runnable anytime via **CF Pilot: Organize Codeforces by Rating**.
- **Root `.cp-pilot/` Metadata Lookup:** Continues finding `.cp-pilot/<file>.json` test cases even after solution files move into rating subfolders (`800/`, `900/`, etc.).
- **Open Problem, Description & Quick Create:** Click **Description** in the Judge toolbar (or the book icon in the editor title bar) to view Codeforces problem metadata, tags, rating, limits, statement, and sample tests beside your code; click Open in Browser anytime, or run **CF Pilot: New Codeforces Problem (ID or URL)** (e.g. `1954A`) to generate a templated file with `.cp-pilot/` metadata and live handle status counter (`CF: Baku_13`).
- **One-Click Submit:** Integrates with [cph-submit](https://github.com/agrawal-d/cph-submit) for Codeforces, plus CSES, AtCoder, CodeChef, and USACO support.

## Install on Any Device

### Windows (PowerShell)
```powershell
git clone https://github.com/SharmaG88/cf-pilot.git
cd cf-pilot
.\install.ps1
```

### macOS / Linux
```bash
git clone https://github.com/SharmaG88/cf-pilot.git
cd cf-pilot
chmod +x install.sh && ./install.sh
```

Or install `cf-pilot-1.2.0.vsix` directly via **Extensions -> `...` -> Install from VSIX...**.

## Rebuild `.vsix` (Windows)
```powershell
.\scripts\build-vsix.ps1
```
