# Video calls for ViciBox agents

An agent opens a video call from ViciBox and sends the customer a link. The customer joins from a phone browser, with no app to install.

## Install
Use an Ubuntu or Debian server with ports 80 and 443 free. For 10 to 13 calls at once, start with 8 dedicated CPUs, 16 GB of memory and 200 Mbps, then load test it. Open these ports in the cloud firewall or router: TCP 80, 443, 7881 and UDP 7882, 3478. Then:

    git clone https://github.com/krishnakp20/video-demo.git
    cd video-demo
    sudo bash setup.sh                    # no domain: uses a free sslip.io name
    sudo bash setup.sh video.example.com  # own domain: point its DNS A record here first
    sudo bash setup.sh local              # office network only, for testing (browsers show a warning)

With your own domain, also point `turn.video.example.com` to the same server. It lets customers on strict networks connect through port 443. Setup says whether this backup route is on.

**Server behind an office router:** give the server a fixed local address and forward the ports above to it, using the same port numbers. If the page opens on mobile data but not inside the office, point the domain to the server's local address in the office DNS or router.

The script prints the agent page and the password for `admin`.

## Users
Log in as `admin`, open **Users** and add a login for each agent. Use the ViciBox user ID as the username, so reports match.

- **Agent:** makes calls, and sees only their own calls and recordings.
- **Supervisor:** sees all calls and recordings, and manages users.
- **admin:** a built-in supervisor. Its password is `ADMIN_PASSWORD` in `.env` (at least 10 characters). After changing it, run `sudo docker compose up -d`.

## Open from the ViciBox agent screen
Campaign > Web Form (one line; replace DOMAIN):

    https://DOMAIN/agent?lead_id=--A--lead_id--B--&phone=--A--phone_number--B--&name=--A--first_name--B--&campaign=--A--campaign--B--

Agents log in once every 12 hours. Open it in its own window, not inside a frame.

## How calls work
- A link works for 2 hours, or until the agent ends the call. Ending a call disconnects the customer and makes the link useless.
- If the agent's connection drops or the page is refreshed, press **Rejoin call**. After 5 minutes away, the call ends by itself.
- Talk time counts only while both sides are connected.
- Customers without a camera can join with voice only.

## Recording
Every call is recorded on the server from start to finish. Agents cannot stop it, and closing the browser does not lose it.

- Each camera and microphone is saved separately. After the call they are merged into one video, customer on the left and agent on the right. It appears in **Reports** some minutes later, one call at a time.
- The recording starts when the customer first joins. Calls the customer never joined are not kept.
- The agent page shows **● Recording**, or a red warning if a call is not being recorded. The app keeps trying to start it again.
- Reports show if a recording may have gaps or has failed. After a failed merge the original files stay in `data/raw`; restarting the app (`sudo docker compose restart app`) tries again.
- Allow about 0.5 GB of disk per hour of video, plus about 2 GB per hour for calls waiting to be merged.
- Do not restart the server or run setup during calls: recordings in progress would be lost.

Setup tests the merge with sample clips before it starts anything. To run that test again: `sudo docker compose run --rm app node recorder.js selftest`

## Commands (run inside this folder)
    sudo docker compose ps          # status
    sudo docker compose logs -f     # errors
    sudo docker compose down        # stop
    sudo docker compose up -d       # start

To update: `git pull`, then run the same setup command as before while no calls are active. Users, reports, passwords and KEEP_DAYS are kept.

Users, recordings, uploads and reports are in `data/`. Back it up. Files are deleted after 90 days (KEEP_DAYS in .env); report rows, with customer names and numbers, are kept.

## Limits
- ViciBox is not updated automatically: agents pause and save the result there themselves.
