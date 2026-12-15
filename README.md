# success-path-library

Deploy: `npx wrangler deploy`

Database ke naye columns/tables (address, fees, absent) pehli request par apne aap ban jaate hain.
Prices aur offer `worker.js` ke upar `PRICE` / `OFFER` me badle ja sakte hain.

## Monthly WhatsApp fees message
Roz subah cron chalta hai: mahina poora hone ke agle din student ko message. 7 din baad bina fees/soochna ke seat apne aap khali NAHI hoti, owner ko Telegram par yaad aata hai aur admin khud seat hatata hai.
- Poora automatic: secrets `WA_TOKEN`, `WA_PHONE_ID` (Meta WhatsApp Business) + approved template `fees_reminder` (language `hi`, {{1}} = naam).
- Secrets na hon to Telegram par har student ka WhatsApp link aata hai (Send dabana hai). Link ke liye `SITE_URL` secret daalein.

## Fees, partial payment, refund
- Jitna student ne diya utna hi receipt me aata hai. Baaki (balance) admin ke Fees tab me dikhta hai; "Fees mili" me "Sirf baaki" chun kar date ke saath baad me jama karein, nayi receipt nikalti hai.
- Late hone par "2 mahine" chun sakte hain (pichhla + naya mahina). Receipt me mahino ke naam aate hain.
- Refund tab: 12 ghante me 1-5 din, 24 ghante me 1-7 din absent par. Paisa wapas nahi hota, agli fees me se katta hai. Ek baar lene ke baad 2 mahine nahi.
- Naye tables (cycles, pay_alloc) aur columns pehli request par khud ban jate hain.

## Absent record, payment history, photo
- Absent record 1 mahine tak admin me dikhta hai; uske baad cron (roz 8:00 IST) auto delete karta hai. Refund ginti `cycles.abs_n` me safe rehti hai.
- Payment history 6 mahine baad auto delete (sirf poori chukayi hui). Baaki wali fees/payment delete nahi hoti.
- Library photos (1 se 11): `assets/library.jpg`, `library1.jpg` ... `library10.jpg` (png/webp/jpeg bhi chalega). Ek se zyada ho to slideshow chalta hai. Photo na ho to frame chhupa rehta hai.

## Refund 5 din rule + Due receipt
- Absent refund tabhi milta hai jab mahina khatam hone ke 5 din ke andar agli fees jama ho. Uske baad refund expire (admin Refund tab me dikhta hai).
- Fees tab me due / record-nahi wale student par "Due receipt" button: proof receipt (UNPAID), database me kuch nahi badalta.
