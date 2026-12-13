# success-path-library

Deploy: `npx wrangler deploy`

Database ke naye columns/tables (address, fees, absent) pehli request par apne aap ban jaate hain.
Prices aur offer `worker.js` ke upar `PRICE` / `OFFER` me badle ja sakte hain.

## Monthly WhatsApp fees message
Roz subah cron chalta hai: mahina poora hone ke agle din student ko message, 8ve din bina fees/soochna ke seat khali.
- Poora automatic: secrets `WA_TOKEN`, `WA_PHONE_ID` (Meta WhatsApp Business) + approved template `fees_reminder` (language `hi`, {{1}} = naam).
- Secrets na hon to Telegram par har student ka WhatsApp link aata hai (Send dabana hai). Link ke liye `SITE_URL` secret daalein.
