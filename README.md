# Video call demo

## Install
Open these ports in the cloud firewall or router: TCP 80, 443, 7881 and UDP 7882. Then:

    git clone https://github.com/krishnakp20/video-demo.git
    cd video-demo
    sudo bash setup.sh                    # no domain: uses a free sslip.io name
    sudo bash setup.sh video.example.com  # own domain: point its DNS A record here first

The script prints the agent page, username and password.

## Open from the ViciBox agent screen
Campaign > Web Form (one line; replace DOMAIN):

    https://DOMAIN/agent?lead_id=--A--lead_id--B--&phone=--A--phone_number--B--&name=--A--first_name--B--&campaign=--A--campaign--B--&agent=--A--user--B--

## Commands (run inside this folder)
    sudo docker compose ps          # status
    sudo docker compose logs -f     # errors
    sudo docker compose down        # stop
    sudo docker compose up -d       # start

Recordings, uploads and reports are in `data/`. Files are deleted after 90 days (KEEP_DAYS in .env).

## Demo limits
- Recording runs in the agent's browser: keep that tab visible, and press Stop recording or End call to save it.
- One shared agent login. The full version needs a login per agent and server-side recording.
- Links work for 2 hours, or until the agent ends the call.
