package cn.groupguard.receipts;

import android.app.Activity;
import android.content.*;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import android.text.InputType;
import java.util.Date;

public class Main extends Activity {
    private TextView state;
    private EditText code;
    private final Handler handler=new Handler(Looper.getMainLooper());
    private final Runnable update=new Runnable(){
        public void run(){
            SharedPreferences p=getSharedPreferences("local",MODE_PRIVATE);
            long last=p.getLong("last",0);
            state.setText("通知访问  "+(Listener.allowed(Main.this)?"已授权":"未开启")+
                "\n监听服务  "+(Listener.connected?"运行中":"未连接")+
                "\n上报状态  "+p.getString("status","尚未配对")+
                "\n上次成功  "+(last==0?"暂无":new Date(last))+
                "\n待发送  "+getSharedPreferences("queue",MODE_PRIVATE).getAll().size()+
                "\n已识别  "+p.getInt("count",0)+"    已丢弃  "+p.getInt("drop",0));
            handler.postDelayed(this,2000);
        }
    };
    public void onCreate(Bundle b){
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        ScrollView sc=new ScrollView(this);
        sc.setFitsSystemWindows(true);
        LinearLayout l=new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        int s=(int)(24*getResources().getDisplayMetrics().density);
        l.setPadding(s,2*s,s,2*s);
        sc.addView(l);
        TextView heading=new TextView(this);
        heading.setTextSize(24);
        heading.setText("收款核对助手");
        l.addView(heading);
        TextView note=new TextView(this);
        note.setText("\n系统授权后可访问通知。仅提取微信、支付宝疑似收款的渠道、金额、时间和事件标识，发送至你配对的服务器。请在账单中核实到账。\n");
        l.addView(note);
        state=new TextView(this);
        state.setLineSpacing(10,1);
        l.addView(state);
        Button settings=new Button(this);
        settings.setText("设置通知访问权限");
        settings.setOnClickListener(v->startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
        l.addView(settings);
        code=new EditText(this);
        code.setHint("粘贴管理后台生成的配对串");
        code.setSingleLine();
        code.setSaveEnabled(false);
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        l.addView(code);
        Button pair=new Button(this);
        pair.setText("连接服务器");
        Runnable save=()->{
            try {
                if(!Listener.allowed(this)) throw new Exception();
                Listener.configure(this,code.getText().toString().trim());
                code.setText("");
                Toast.makeText(this,"已保存，等待监听服务连接",Toast.LENGTH_SHORT).show();
            }catch(Exception e){Toast.makeText(this,"请检查通知权限、配对串和设备密钥",Toast.LENGTH_LONG).show();}
        };
        pair.setOnClickListener(v->{
            if (!getSharedPreferences("local",MODE_PRIVATE).contains("config")) {save.run();return;}
            new android.app.AlertDialog.Builder(this)
                .setTitle("重新配对？")
                .setMessage("请先核账并撤销旧设备。重新配对会清空本机待发送记录，避免发送给新服务器。")
                .setNegativeButton("取消",null)
                .setPositiveButton("清空并配对",(d,i)->save.run()).show();
        });
        l.addView(pair);
        setContentView(sc);
    }
    protected void onResume(){super.onResume();handler.post(update);}
    protected void onPause(){handler.removeCallbacks(update);super.onPause();}
}
