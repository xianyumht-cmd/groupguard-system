package cn.groupguard.receipts;

import android.app.*;
import android.content.*;
import android.service.notification.*;
import android.security.keystore.*;
import android.util.Base64;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.security.*;
import java.security.cert.*;
import javax.net.ssl.*;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import java.util.*;
import java.util.concurrent.*;
import static java.nio.charset.StandardCharsets.UTF_8;

public class Listener extends NotificationListenerService {
    static volatile boolean connected;
    private ScheduledExecutorService pool;
    private SharedPreferences local,queue;
    private int failures;
    private long next;
    static boolean allowed(Context c){
        return c.getSystemService(NotificationManager.class)
            .isNotificationListenerAccessGranted(new ComponentName(c,Listener.class));
    }
    static String hex(byte[] b){
        StringBuilder s=new StringBuilder();
        for(byte a:b) s.append(Integer.toHexString((a&255)+256).substring(1));
        return s.toString();
    }
    static String random(){
        byte[] b=new byte[32];
        new SecureRandom().nextBytes(b);
        return hex(b);
    }
    private static SecretKey key() throws Exception {
        KeyStore ks=KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if(ks.containsAlias("receipt")) return (SecretKey)ks.getKey("receipt",null);
        KeyGenerator g=KeyGenerator.getInstance("AES","AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder("receipt",KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build());
        return g.generateKey();
    }
    static synchronized void configure(Context ctx,String code) throws Exception {
        String[] a=code.split("\\|",-1);
        if(a.length!=3 || !a[0].matches("https://(?:10\\.|192\\.168\\.|172\\.(?:1[6-9]|2[0-9]|3[01])\\.)[0-9.]+:[0-9]{4,5}") ||
           !a[1].matches("[0-9a-f]{64}") || !a[2].matches("[0-9a-f]{48}")) throw new IOException();
        SharedPreferences p=ctx.getSharedPreferences("local",MODE_PRIVATE);
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE,key());
        String payload=code+"|"+random()+"|"+random();
        String secret=Base64.encodeToString(c.doFinal(payload.getBytes(UTF_8)),Base64.NO_WRAP);
        if(!ctx.getSharedPreferences("queue",MODE_PRIVATE).edit().clear().commit()) throw new IOException();
        if(!p.edit().clear().putString("iv",Base64.encodeToString(c.getIV(),Base64.NO_WRAP))
            .putString("config",secret).putString("status","等待配对").commit()) throw new IOException();
    }
    public void onListenerConnected(){
        if(connected) return;
        local=getSharedPreferences("local",MODE_PRIVATE);
        queue=getSharedPreferences("queue",MODE_PRIVATE);
        connected=true;
        pool=Executors.newSingleThreadScheduledExecutor();
        pool.scheduleWithFixedDelay(this::sync,0,15,TimeUnit.SECONDS);
    }
    public void onListenerDisconnected(){
        connected=false;
        if(pool!=null) pool.shutdownNow();
        requestRebind(new ComponentName(this,Listener.class));
    }
    public void onDestroy(){
        connected=false;
        if(pool!=null) pool.shutdownNow();
        super.onDestroy();
    }
    public void onNotificationPosted(StatusBarNotification sb){
        if(!connected || !local.contains("config")) return;
        String pkg=sb.getPackageName();
        String ch=pkg.equals("com.tencent.mm")?"wechat":pkg.equals("com.eg.android.AlipayGphone")?"alipay":null;
        if(ch==null || (sb.getNotification().flags & Notification.FLAG_GROUP_SUMMARY)!=0) return;
        try {
            android.os.Bundle b=sb.getNotification().extras;
            int amount=Parser.cents(ch,b.getCharSequence(Notification.EXTRA_TITLE,"").toString(),
                b.getCharSequence(Notification.EXTRA_TEXT,"").toString());
            if(amount<=0) return;
            String id=hex(MessageDigest.getInstance("SHA-256").digest(
                (sb.getKey()+"|"+sb.getPostTime()+"|"+amount).getBytes(UTF_8)));
            if(queue.contains(id)) return;
            if(queue.getAll().size()>=256){ drop();return; }
            JSONObject o=new JSONObject().put("kind","receipt").put("id",id).put("channel",ch)
                .put("amount",amount).put("time",sb.getPostTime());
            queue.edit().putString(id,o.toString()).apply();
            local.edit().putInt("count",local.getInt("count",0)+1).apply();
        }catch(Exception e){drop();}
    }
    private void drop(){local.edit().putInt("drop",local.getInt("drop",0)+1).apply();}
    private void sync(){
        long now=System.currentTimeMillis();
        String cfg=local.getString("config","");
        if(cfg.isEmpty())return;
        try {
            Map<String,?> pending=queue.getAll();
            for(String id:pending.keySet()){
                if(now-new JSONObject((String)pending.get(id)).getLong("time")>=86400000){
                    queue.edit().remove(id).apply(); drop();
                }
            }
            if(now<next && local.getBoolean("paired",false) && (failures>0 || pending.isEmpty())) return;
            Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(local.getString("iv",""),0)));
            String[] a=new String(c.doFinal(Base64.decode(cfg,0)),UTF_8).split("\\|");
            if(!local.getBoolean("paired",false)){
                post(a,new JSONObject().put("kind","pair").put("code",a[2]));
                if(!cfg.equals(local.getString("config","")))return;
                local.edit().putBoolean("paired",true).commit();
            }
            post(a,new JSONObject().put("kind","heartbeat").put("enabled",connected&&allowed(this)));
            int sent=0;
            for(String id:pending.keySet()){
                if(!connected || !cfg.equals(local.getString("config","")) || ++sent>10)break;
                String event=(String)pending.get(id);
                if(!event.equals(queue.getString(id,"")))continue;
                try{post(a,new JSONObject(event));}catch(IllegalArgumentException invalid){drop();}
                queue.edit().remove(id).commit();
            }
            failures=0;next=now+60000;
            local.edit().putLong("last",now).putString("status","已连接").apply();
        }catch(Exception e){
            next=now+Math.min(120000,15000L<<Math.min(failures++,3));
            local.edit().putString("status",e instanceof SecurityException?"配对失效，请检查后台":"连接失败，将重试").apply();
        }
    }
    private void post(String[] a,JSONObject data) throws Exception {
        data.put("device",a[3]).put("token",a[4]).put("ts",System.currentTimeMillis()).put("nonce",random());
        SSLContext tls=SSLContext.getInstance("TLS");
        tls.init(null,new TrustManager[]{new X509TrustManager(){
            public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
            public void checkClientTrusted(X509Certificate[] chain,String type) throws CertificateException{throw new CertificateException();}
            public void checkServerTrusted(X509Certificate[] chain,String type) throws CertificateException{
                if(chain==null || chain.length==0)throw new CertificateException();
                chain[0].checkValidity();
                try{
                    if(!a[1].equals(hex(MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded())))) throw new CertificateException();
                }catch(NoSuchAlgorithmException e){throw new CertificateException();}
            }
        }},null);
        HttpsURLConnection conn=(HttpsURLConnection)new URL(a[0]+"/v1").openConnection(Proxy.NO_PROXY);
        try {
            conn.setSSLSocketFactory(tls.getSocketFactory());
            conn.setConnectTimeout(5000);conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type","application/json");
            byte[] bytes=data.toString().getBytes(UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try(OutputStream out=conn.getOutputStream()){out.write(bytes);}
            int rc=conn.getResponseCode();
            if(rc==403)throw new SecurityException();
            if(rc==422)throw new IllegalArgumentException();
            if(rc!=204)throw new IOException();
        } finally{conn.disconnect();}
    }
}
