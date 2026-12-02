# TLS certificate

## Where it is

nginx reads the control room's certificate and key from:

| File | Path | Contents |
|---|---|---|
| Certificate | `/etc/youtube-control-room/tls/fullchain.pem` | server certificate, followed by any intermediates (PEM) |
| Private key | `/etc/youtube-control-room/tls/privkey.pem` | the matching key (PEM, no passphrase) |

Either one can be a real file or a link to a file elsewhere. To see which, and when the certificate expires:

    ls -l /etc/youtube-control-room/tls/
    openssl x509 -in /etc/youtube-control-room/tls/fullchain.pem -noout -subject -enddate -ext subjectAltName

If the install found no certificate, it created a self-signed one there. Browsers and keyers warn about
a self-signed certificate until they are told to trust it. Upgrades never replace existing files or links.

## Use your own certificate

Run these as root. Either link to where your certificate already lives (renewals there are picked up
after a reload):

    ln -sf /path/to/fullchain.pem /etc/youtube-control-room/tls/fullchain.pem
    ln -sf /path/to/privkey.pem  /etc/youtube-control-room/tls/privkey.pem

or copy the files in. `--remove-destination` replaces a link instead of writing into the file it points to:

    cp --remove-destination new-fullchain.pem /etc/youtube-control-room/tls/fullchain.pem
    cp --remove-destination new-privkey.pem   /etc/youtube-control-room/tls/privkey.pem
    chmod 600 /etc/youtube-control-room/tls/privkey.pem

Then check the configuration and load it. The reload happens only if the check passes:

    nginx -t && systemctl reload nginx

The certificate must cover every host name people and keyers use to reach the server.

## Make a new self-signed certificate

    rm /etc/youtube-control-room/tls/fullchain.pem /etc/youtube-control-room/tls/privkey.pem
    /usr/lib/youtube-control-room/make-cert.sh /etc/youtube-control-room/tls your.host.name
    nginx -t && systemctl reload nginx

## Removing the package

`apt remove` keeps the certificate. `apt purge` deletes `/etc/youtube-control-room/`; files that links
point to are left alone.
