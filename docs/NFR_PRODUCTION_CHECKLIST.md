# Direct SOS — User-Owned Production Deployment & Operational Checklist

These 18 items cannot be executed from local application code and must be completed by the system owner / operations team:

1. **Hostinger Deployment & Node.js Runtime (>= 22.0.0):** Deploy `backend/` with `npm ci --omit=dev` on Node 22+. Blocks launch: **Yes**.
2. **Production Environment Variables & Secrets:** Configure `MONGODB_URI`, `JWT_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`, `FIREBASE_*`, `R2_*`, `AGORA_*` in Hostinger without committing `.env`. Blocks launch: **Yes**.
3. **MongoDB Atlas Production Configuration:** Enable TLS, IP allowlisting/VPC peering, least-privilege DB user, and verify TTL indexes (`NormalTrackingLocations`, `YellowCodeEvents`). Blocks launch: **Yes**.
4. **Production TLS & Domain Configuration:** Verify HTTPS + `https://snowy-mediumslateblue-tiger-34.hostingersite.com/.well-known/assetlinks.json` for Android App Links. Blocks launch: **Yes**.
5. **Production Backup Scheduling & Retention:** Enable MongoDB Atlas automated snapshots & retention policy. Blocks launch: **Yes**.
6. **Actual Backup Restoration Test:** Run a real restore drill against a staging cluster and verify RPO/RTO. Blocks launch: **Yes**.
7. **Production Monitoring & Uptime Measurement:** Configure external uptime probes against `/api/health/live` and `/api/health/ready` + alert routing. Blocks launch: **Yes**.
8. **99.9% Availability / SLA Evidence:** Measure actual production uptime over time via Hostinger/monitoring metrics. Blocks launch: **No (post-launch SLA evidence)**.
9. **Real Emergency Alert Delivery Timing (<15s) & Carrier Testing:** Measure end-to-end SOS push/SMS/email latency on live networks. Blocks launch: **Yes**.
10. **Physical Android Device & Permission Testing:** Verify GPS, 5-min Normal Tracking, 3-hr SOS Live Tracking, 50m Yellow Code geofencing, camera/mic, widget, 3x Volume Down shortcut, and Stop Sharing on physical phones. Blocks launch: **Yes**.
11. **Firebase Production Configuration & Delivery Verification:** Confirm FCM delivery in foreground, background, and killed states on physical handsets. Blocks launch: **Yes**.
12. **Email / SMS Provider Production Configuration:** Verify domain DKIM/SPF in Resend and live SMS/voice carrier configuration. Blocks launch: **Yes**.
13. **MFA Production Usability & Recovery Testing:** Test TOTP enrollment, challenge verification, and single-use recovery codes with real authenticator apps. Blocks launch: **Recommended before Admin onboarding**.
14. **Legal / Privacy Policy Approval & Compliance Certifications:** Obtain legal sign-off on consent agreements, retention policies, and any ISO/SOC requirements. Blocks launch: **Yes**.
15. **Staff & Administrator Training:** Conduct User, People Leader, and Admin training on SOS, Stop Sharing, Welfare Timer, Check-In/Out, and Yellow Code. Blocks launch: **Yes**.
16. **Support Procedures & Incident Response:** Establish 24/7 support escalation and incident response runbooks. Blocks launch: **Yes**.
17. **Staged Production Rollout & Acceptance Approval:** Execute pilot rollout, monitor `/api/health/diagnostics`, and sign off on production acceptance. Blocks launch: **Yes**.
18. **Hostinger Security Scan After Deployment:** Re-run Hostinger's vulnerability scanner after deploying the updated `backend/package-lock.json` (`0` production npm vulnerabilities locally). Blocks launch: **Yes**.

