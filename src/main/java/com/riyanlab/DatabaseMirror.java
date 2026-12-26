package com.riyanlab;

import java.sql.*;
import java.util.*;
import java.util.stream.Collectors;

/**
 * Copies one application schema between the original and the replica database (see DatabaseBackup).
 * Every table is compared by primary key and row checksum, so only changed rows are downloaded: the free
 * Neon plan allows 5 GB of transfer a month. Works for any table with a primary key, so a table added by a
 * later migration needs no change here. The caller owns both transactions.
 */
final class DatabaseMirror {
    record Table(String name,List<String> columns,List<String> types,List<String> key,List<Unique> uniques){
        String keySql(){return "jsonb_build_array("+key.stream().map(c->q(c)+"::text").collect(Collectors.joining(","))+")::text";}
    }
    record Unique(List<String> columns,String predicate){}
    record Row(String digest,long updated){}
    record Result(int copied,int deleted){Result plus(Result o){return new Result(copied+o.copied,deleted+o.deleted);}}
    private static final int CHUNK=500;
    private final String schema;
    DatabaseMirror(String schema){this.schema=schema;}
    static String q(String name){return "\""+name.replace("\"","\"\"")+"\"";}
    private String table(String name){return q(schema)+"."+q(name);}

    /** Same text form for every value on both sides, so checksums can be compared. */
    static void prepare(Connection c)throws SQLException{
        c.setAutoCommit(false);
        try(var s=c.createStatement()){s.execute("SET LOCAL TIME ZONE 'UTC'");s.execute("SET LOCAL extra_float_digits=1");s.execute("SET LOCAL statement_timeout='120s'");}
    }

    /** Makes the target identical to the source. */
    Result mirror(Connection source,Connection target)throws SQLException{
        var tables=sameTables(source,target);
        if(count(source,"auth_users")==0&&count(target,"auth_users")>0)
            throw new IllegalStateException("The source has no accounts but the copy has: not replacing the copy with an empty database");
        var copy=new HashMap<String,List<String>>();var delete=new HashMap<String,List<String>>();
        for(var t:tables){
            var from=rows(source,t);var to=rows(target,t);
            copy.put(t.name(),from.keySet().stream().filter(k->!to.containsKey(k)||!to.get(k).digest().equals(from.get(k).digest())).toList());
            delete.put(t.name(),to.keySet().stream().filter(k->!from.containsKey(k)).toList());
        }
        var result=apply(source,target,tables,copy,delete);
        raiseSequences(source,target);
        return result;
    }

    /**
     * Brings the changes made on the replica back into the original without losing what the original saved
     * after the last nightly copy. The baseline is the replica as it was when it took over, so each side's own
     * changes are known. A row changed on both sides keeps the newer version.
     */
    Result merge(Connection replica,Connection original,String baselineTable)throws SQLException{
        var tables=sameTables(replica,original);
        var copy=new HashMap<String,List<String>>();var delete=new HashMap<String,List<String>>();
        for(var t:tables){
            var from=rows(replica,t);var to=rows(original,t);var base=new HashMap<String,String>();
            try(var ps=replica.prepareStatement("SELECT row_key,digest FROM "+baselineTable+" WHERE table_name=?")){
                ps.setString(1,t.name());try(var rs=ps.executeQuery()){while(rs.next())base.put(rs.getString(1),rs.getString(2));}
            }
            var take=new ArrayList<String>();
            for(var e:from.entrySet()){
                Row r=e.getValue(),o=to.get(e.getKey());String b=base.get(e.getKey());
                if(r.digest().equals(b))continue;                       // the replica did not change it
                if(o==null||o.digest().equals(b)){take.add(e.getKey());continue;} // only the replica changed it
                if(!o.digest().equals(r.digest())&&r.updated()>=o.updated())take.add(e.getKey());
            }
            copy.put(t.name(),take);
            delete.put(t.name(),to.keySet().stream().filter(k->base.containsKey(k)&&!from.containsKey(k)).toList());
        }
        var result=apply(replica,original,tables,copy,delete);
        raiseSequences(replica,original);
        return result;
    }

    /** Records every row's checksum, inside the database itself. */
    void saveBaseline(Connection c,String baselineTable)throws SQLException{
        for(var t:tables(c))try(var s=c.createStatement()){
            s.executeUpdate("INSERT INTO "+baselineTable+"(table_name,row_key,digest) SELECT '"+t.name().replace("'","''")+"',"+t.keySql()+",md5(t::text) FROM "+table(t.name())+" t");
        }
    }

    /** New ids on this side start far above the other side's, so rows saved after the last copy never share an id. */
    void skipIds(Connection c,long by)throws SQLException{
        try(var s=c.createStatement()){
            s.execute("SELECT setval(format('%I.%I',schemaname,sequencename)::regclass,COALESCE(last_value,start_value)+"+by+") FROM pg_sequences WHERE schemaname='"+schema+"'");
        }
    }

    private void raiseSequences(Connection source,Connection target)throws SQLException{
        try(var s=source.createStatement();var rs=s.executeQuery("SELECT sequencename,last_value FROM pg_sequences WHERE schemaname='"+schema+"' AND last_value IS NOT NULL");
            var ps=target.prepareStatement("SELECT setval(format('%I.%I',schemaname,sequencename)::regclass,GREATEST(COALESCE(last_value,?),?)) FROM pg_sequences WHERE schemaname='"+schema+"' AND sequencename=?")){
            while(rs.next()){ps.setLong(1,rs.getLong(2));ps.setLong(2,rs.getLong(2));ps.setString(3,rs.getString(1));ps.execute();}
        }
    }

    private long count(Connection c,String name)throws SQLException{
        try(var s=c.createStatement();var rs=s.executeQuery("SELECT count(*) FROM "+table(name))){rs.next();return rs.getLong(1);}
    }

    private Map<String,Row> rows(Connection c,Table t)throws SQLException{
        String updated=t.columns().contains("updated_at")?"COALESCE((extract(epoch FROM t.updated_at)*1000000)::bigint,0)":"0";
        var out=new HashMap<String,Row>();
        try(var s=c.createStatement()){
            s.setFetchSize(5000);
            try(var rs=s.executeQuery("SELECT "+t.keySql()+",md5(t::text),"+updated+" FROM "+table(t.name())+" t")){
                while(rs.next())out.put(rs.getString(1),new Row(rs.getString(2),rs.getLong(3)));
            }
        }
        return out;
    }

    private Result apply(Connection source,Connection target,List<Table> tables,Map<String,List<String>> copy,Map<String,List<String>> delete)throws SQLException{
        int copied=0,deleted=0;
        for(var t:tables.reversed()){ // children before parents
            var keys=delete.get(t.name());if(keys.isEmpty())continue;
            try(var ps=target.prepareStatement("DELETE FROM "+table(t.name())+" WHERE "+t.keySql()+"=ANY(?)")){ps.setArray(1,target.createArrayOf("text",keys.toArray()));deleted+=ps.executeUpdate();}
        }
        for(var t:tables){ // parents before children
            var keys=copy.get(t.name());if(keys.isEmpty())continue;
            stage(source,target,t,keys);
            clearConflicts(target,t);
            String cols=t.columns().stream().map(DatabaseMirror::q).collect(Collectors.joining(","));
            String set=t.columns().stream().filter(c->!t.key().contains(c)).map(c->q(c)+"=EXCLUDED."+q(c)).collect(Collectors.joining(","));
            try(var s=target.createStatement()){
                copied+=s.executeUpdate("INSERT INTO "+table(t.name())+"("+cols+") SELECT "+cols+" FROM pg_temp.sync_stage ON CONFLICT ("
                    +t.key().stream().map(DatabaseMirror::q).collect(Collectors.joining(","))+") DO "+(set.isEmpty()?"NOTHING":"UPDATE SET "+set));
                s.execute("DROP TABLE pg_temp.sync_stage");
            }
        }
        return new Result(copied,deleted);
    }

    private void stage(Connection source,Connection target,Table t,List<String> keys)throws SQLException{
        try(var s=target.createStatement()){s.execute("CREATE TEMP TABLE sync_stage ON COMMIT DROP AS SELECT * FROM "+table(t.name())+" WITH NO DATA");}
        String read="SELECT "+t.columns().stream().map(c->q(c)+"::text").collect(Collectors.joining(","))+" FROM "+table(t.name())+" WHERE "+t.keySql()+"=ANY(?)";
        String write="INSERT INTO pg_temp.sync_stage("+t.columns().stream().map(DatabaseMirror::q).collect(Collectors.joining(","))+") VALUES("
            +t.types().stream().map(type->"CAST(? AS "+type+")").collect(Collectors.joining(","))+")";
        try(var in=source.prepareStatement(read);var out=target.prepareStatement(write)){
            for(int i=0;i<keys.size();i+=CHUNK){
                in.setArray(1,source.createArrayOf("text",keys.subList(i,Math.min(keys.size(),i+CHUNK)).toArray()));
                try(var rs=in.executeQuery()){
                    while(rs.next()){for(int c=1;c<=t.columns().size();c++)out.setString(c,rs.getString(c));out.addBatch();}
                }
                out.executeBatch();
            }
        }
    }

    /** Both sides may have created the same thing under different ids (one news link, one daily task): keep the copied one. */
    private void clearConflicts(Connection target,Table t)throws SQLException{
        for(var u:t.uniques()){
            String cols=u.columns().stream().map(DatabaseMirror::q).collect(Collectors.joining(",")),where=u.predicate()==null?"":" WHERE "+u.predicate();
            String same=u.columns().stream().map(c->"a."+q(c)+"=b."+q(c)).collect(Collectors.joining(" AND "));
            String side="(SELECT "+t.keySql()+" AS row_key,"+cols+" FROM %s"+where+")";
            try(var s=target.createStatement()){
                s.executeUpdate("DELETE FROM "+table(t.name())+" WHERE "+t.keySql()+" IN (SELECT a.row_key FROM "+side.formatted(table(t.name()))+" a JOIN "
                    +side.formatted("pg_temp.sync_stage")+" b ON "+same+" AND a.row_key<>b.row_key)");
            }
        }
    }

    private List<Table> sameTables(Connection a,Connection b)throws SQLException{
        var x=tables(a);var y=tables(b);
        if(!x.equals(y))throw new IllegalStateException("The two databases have different tables or columns");
        return x;
    }

    /** All application tables, parents before the tables that reference them. */
    List<Table> tables(Connection c)throws SQLException{
        var found=new TreeMap<String,Table>();
        try(var ps=c.prepareStatement("""
            SELECT c.relname,a.attname,format_type(a.atttypid,a.atttypmod),
              (SELECT array_position(i.indkey::int2[],a.attnum) FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary)
            FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
            WHERE c.relnamespace=?::regnamespace AND c.relkind='r' AND c.relname<>'flyway_schema_history'
            ORDER BY c.relname,a.attnum""")){
            ps.setString(1,q(schema));
            try(var rs=ps.executeQuery()){
                while(rs.next()){
                    var t=found.computeIfAbsent(rs.getString(1),n->new Table(n,new ArrayList<>(),new ArrayList<>(),new ArrayList<>(),new ArrayList<>()));
                    t.columns().add(rs.getString(2));t.types().add(rs.getString(3));
                    if(rs.getObject(4)!=null)t.key().add(rs.getString(2));
                }
            }
        }
        for(var t:found.values())if(t.key().isEmpty())throw new IllegalStateException("Table "+t.name()+" needs a primary key to be copied");
        try(var ps=c.prepareStatement("""
            SELECT t.relname,(SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum),
              pg_get_expr(i.indpred,i.indrelid)
            FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_class x ON x.oid=i.indexrelid
            WHERE t.relnamespace=?::regnamespace AND i.indisunique AND NOT i.indisprimary AND i.indexprs IS NULL ORDER BY t.relname,x.relname""")){
            ps.setString(1,q(schema));
            try(var rs=ps.executeQuery()){
                while(rs.next()){var t=found.get(rs.getString(1));if(t!=null)t.uniques().add(new Unique(List.of((String[])rs.getArray(2).getArray()),rs.getString(3)));}
            }
        }
        var parents=new HashMap<String,Set<String>>();
        try(var ps=c.prepareStatement("SELECT a.relname,b.relname FROM pg_constraint f JOIN pg_class a ON a.oid=f.conrelid JOIN pg_class b ON b.oid=f.confrelid WHERE f.contype='f' AND f.connamespace=?::regnamespace AND a.oid<>b.oid")){
            ps.setString(1,q(schema));
            try(var rs=ps.executeQuery()){while(rs.next())parents.computeIfAbsent(rs.getString(1),k->new HashSet<>()).add(rs.getString(2));}
        }
        var ordered=new ArrayList<Table>();var done=new HashSet<String>();
        while(done.size()<found.size()){
            int before=done.size();
            for(var t:found.values())if(!done.contains(t.name())&&done.containsAll(parents.getOrDefault(t.name(),Set.of()))){ordered.add(t);done.add(t.name());}
            if(done.size()==before)throw new IllegalStateException("Tables reference each other in a circle");
        }
        return ordered;
    }
}
