param([string]$SDK="$env:LOCALAPPDATA\Android\Sdk")
$ErrorActionPreference="Stop"
function Invoke-Checked($program) {
  & $program @args
  if ($LASTEXITCODE -ne 0) {throw "$program failed"}
}
Push-Location $PSScriptRoot
try {
  $bt="$SDK\build-tools\35.0.0"
  $lib="$SDK\platforms\android-35\android.jar"
  $out=Join-Path $PSScriptRoot ("build\"+[guid]::NewGuid().ToString("N"))
  New-Item -Type Directory -Force "$out\classes","$out\test" | Out-Null
  Invoke-Checked javac -encoding UTF-8 -d "$out\test" src/Parser.java ParserTest.java
  Invoke-Checked java -ea -cp "$out\test" cn.groupguard.receipts.ParserTest
  Invoke-Checked javac -encoding UTF-8 --release 8 -classpath $lib -d "$out\classes" src/Parser.java src/Main.java src/Listener.java
  Invoke-Checked jar cf "$out\app.jar" -C "$out\classes" .
  Invoke-Checked "$bt\d8.bat" --min-api 26 --lib $lib --output $out "$out\app.jar"
  Invoke-Checked "$bt\aapt2.exe" link -I $lib --manifest AndroidManifest.xml -o "$out\base.apk"
  Invoke-Checked jar uf "$out\base.apk" -C $out classes.dex
  Invoke-Checked "$bt\zipalign.exe" -f 4 "$out\base.apk" "$out\aligned.apk"
  $ks=Join-Path $PSScriptRoot 'build\diagnostic.jks'
  if (!(Test-Path $ks)) {
    Invoke-Checked keytool -genkeypair -keystore $ks -alias diagnostic -keyalg RSA -keysize 3072 -validity 3650 -storepass android -keypass android -dname "CN=GroupGuard Diagnostic"
  }
  $apk=Join-Path $PSScriptRoot 'build\GroupGuard-Receipt.apk'
  Invoke-Checked "$bt\apksigner.bat" sign --ks $ks --ks-pass pass:android --out $apk "$out\aligned.apk"
  Invoke-Checked "$bt\apksigner.bat" verify --verbose $apk
  Get-FileHash $apk
}finally{Pop-Location}
