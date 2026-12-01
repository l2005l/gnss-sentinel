# GNSS Sentinel - גרסת טלפון (PWA)
קבצים סטטיים בלבד (בלי שרת). חובה להגיש ב-HTTPS (או localhost), אחרת הדפדפן חוסם מיקום והתקנה.

## העלאה לתת-דומיין (למשל gnss.hania360.com)
**Cloudflare Pages:** Workers & Pages → Create → Pages → Upload assets → גררו את תוכן התיקייה הזו → Deploy.
אחר כך Custom domains → Set up a domain → `gnss.hania360.com` (אם הדומיין ב-Cloudflare, ה-DNS נוצר לבד; אחרת הוסיפו CNAME לכתובת *.pages.dev).
חלופות: GitHub Pages / Netlify / כל אחסון סטטי עם HTTPS.

## התקנה באנדרואיד
פתחו את הכתובת ב-Chrome ← תפריט ⋮ ← "התקן אפליקציה" / "הוסף למסך הבית". אשרו הרשאת מיקום (והתראות).
לניטור רציף: "מסך דלוק" + השבתת חיסכון בסוללה לאפליקציה. הדפדפן מושהה כשהמסך כבוי.
