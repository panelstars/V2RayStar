# -*- coding: utf-8 -*-
"""بعد از flutter create اجرا شود — مجوزها، minSdk، برچسب اپ و حافظه‌ی gradle را تنظیم می‌کند."""
import io
import os
import re
import shutil

APP = os.path.dirname(os.path.abspath(__file__))

# ─── ۰) فایل‌های تولیدی flutter create را که به بیلد ربطی ندارند پاک کن ───
# (تستِ تولیدی به MyApp ارجاع می‌دهد و کامپایل را می‌شکند)
for stale in [
    os.path.join(APP, 'test'),
    os.path.join(APP, 'analysis_options.yaml'),
]:
    if os.path.isdir(stale):
        shutil.rmtree(stale, ignore_errors=True)
        print('removed dir', os.path.basename(stale))
    elif os.path.exists(stale):
        os.remove(stale)
        print('removed', os.path.basename(stale))

# ─── ۱) AndroidManifest: مجوز اینترنت/سرویس پیش‌زمینه + ترافیک http ───
mp = os.path.join(APP, 'android/app/src/main/AndroidManifest.xml')
s = io.open(mp, encoding='utf-8').read()
if 'android.permission.INTERNET' not in s:
    s = s.replace('<application', '    <uses-permission android:name="android.permission.INTERNET"/>\n    <application', 1)
if 'FOREGROUND_SERVICE' not in s:
    s = s.replace(
        '<uses-permission android:name="android.permission.INTERNET"/>',
        '<uses-permission android:name="android.permission.INTERNET"/>\n    <uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>',
        1,
    )
if 'usesCleartextTraffic' not in s:
    s = s.replace('<application', '<application\n        android:usesCleartextTraffic="true"', 1)
s = re.sub(r'android:label="[^"]*"', 'android:label="V2Ray Star"', s)
io.open(mp, 'w', encoding='utf-8').write(s)
print('manifest OK')

# ─── ۲) minSdk = 24 ───
for cand in ['android/app/build.gradle', 'android/app/build.gradle.kts']:
    p = os.path.join(APP, cand)
    if os.path.exists(p):
        g = io.open(p, encoding='utf-8').read()
        g = re.sub(r'minSdk\s*=\s*flutter\.minSdkVersion', 'minSdk = 24', g)
        g = re.sub(r'minSdkVersion\s+flutter\.minSdkVersion', 'minSdkVersion 24', g)
        io.open(p, 'w', encoding='utf-8').write(g)
        print('minSdk OK in', cand)

# ─── ۳) حافظه‌ی gradle (برای ماشین‌های کم‌رم) ───
gp = os.path.join(APP, 'android/gradle.properties')
if os.path.exists(gp):
    g = io.open(gp, encoding='utf-8').read()
    if 'org.gradle.jvmargs' in g:
        g = re.sub(r'org\.gradle\.jvmargs=.*', 'org.gradle.jvmargs=-Xmx1536M -XX:MaxMetaspaceSize=512M', g)
    else:
        g += '\norg.gradle.jvmargs=-Xmx1536M -XX:MaxMetaspaceSize=512M\n'
    if 'kotlin.daemon.jvmargs' not in g:
        g += 'kotlin.daemon.jvmargs=-Xmx768M\n'
    if 'org.gradle.workers.max' not in g:
        g += 'org.gradle.workers.max=2\n'
    io.open(gp, 'w', encoding='utf-8').write(g)
    print('gradle.properties OK')

print('android patched OK')
