# HaniaJam

זיהוי שיבוש והטעיית GPS. הקוד של כל החלקים נמצא כאן:

| תיקייה | מה זה |
|---|---|
| `/` (שורש) | אפליקציית הרשת (PWA) שמוגשת ב-**jam.hania360.com**: בדיקה מעמיקה, דוחות, מעקב רציף |
| `android/` | מעטפת אנדרואיד עם גשר GNSS (עוצמת לוויינים, AGC, מיקום רשת, מיקום מדומה) + בנייה אוטומטית ל-APK |
| `desktop/` | דשבורד Python למחשב עם RTL-SDR: תדר, רוחב פס, כיוון, דוח מעמיק |

## הורדה לטלפון
**https://jam.hania360.com/HaniaJam.apk** (מתעדכן אוטומטית אחרי כל שינוי ב-`android/`).

פרטים: [`android/README.md`](android/README.md), [`desktop/README.md`](desktop/README.md).
