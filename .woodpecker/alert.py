"""Email the owner when a Woodpecker pipeline on main fails. Standard library only.

Secrets (Woodpecker org secrets): SMTP_URL = smtps://user:password@host:465
(or smtp://...:587 for STARTTLS), ALERT_TO = comma-separated addresses.
"""
import os
import smtplib
import ssl
import sys
from email.message import EmailMessage
from urllib.parse import unquote, urlparse

env = os.environ.get
url = urlparse(env("SMTP_URL", ""))
to = [a.strip() for a in env("ALERT_TO", "").split(",") if a.strip()]
if not url.hostname or not to:
    sys.exit("alert: SMTP_URL or ALERT_TO secret missing; no email sent")

repo, workflow = env("CI_REPO", "?"), env("CI_WORKFLOW_NAME", "?")
sha = env("CI_COMMIT_SHA", "?")[:12]
msg = EmailMessage()
msg["Subject"] = f"[CI failed] {repo} {workflow} on {env('CI_COMMIT_BRANCH', '?')} @ {sha}"
msg["From"] = unquote(url.username or "") or to[0]
msg["To"] = ", ".join(to)
msg.set_content(
    f"{repo}: the '{workflow}' workflow failed.\n\n"
    f"Commit:   {sha} by {env('CI_COMMIT_AUTHOR', '?')}\n"
    f"Message:  {env('CI_COMMIT_MESSAGE', '').splitlines()[0] if env('CI_COMMIT_MESSAGE') else ''}\n"
    f"Pipeline: {env('CI_PIPELINE_URL', '?')}\n\n"
    "For a deploy failure, sm-deploy has already tried to restore the previous commit.\n"
    "Check on the server: sm-deploy status; tail /var/log/sm-deploy/deploy.log\n"
)

ctx = ssl.create_default_context()
port = url.port or (465 if url.scheme == "smtps" else 587)
if url.scheme == "smtps":
    server = smtplib.SMTP_SSL(url.hostname, port, context=ctx, timeout=30)
else:
    server = smtplib.SMTP(url.hostname, port, timeout=30)
    server.starttls(context=ctx)
with server:
    if url.username:
        server.login(unquote(url.username), unquote(url.password or ""))
    server.send_message(msg)
print(f"alert: sent to {', '.join(to)}")
