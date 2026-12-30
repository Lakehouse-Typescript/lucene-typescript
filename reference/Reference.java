import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.apache.lucene.analysis.standard.StandardAnalyzer;
import org.apache.lucene.analysis.tokenattributes.*;
import org.apache.lucene.document.*;
import org.apache.lucene.index.*;
import org.apache.lucene.search.*;
import org.apache.lucene.search.similarities.BM25Similarity;
import org.apache.lucene.store.ByteBuffersDirectory;
import org.apache.lucene.util.BytesRef;

// A line-based oracle. Only the local comparison script needs Java or Lucene.
class Reference {
  static String decode(String value) {
    return new String(Base64.getDecoder().decode(value), StandardCharsets.UTF_8);
  }

  static String analyze(StandardAnalyzer analyzer, String text) throws IOException {
    var out = new StringBuilder("A");
    try (var tokens = analyzer.tokenStream("body", text)) {
      var term = tokens.addAttribute(CharTermAttribute.class);
      var offsets = tokens.addAttribute(OffsetAttribute.class);
      var increment = tokens.addAttribute(PositionIncrementAttribute.class);
      int position = -1;
      tokens.reset();
      while (tokens.incrementToken()) {
        position += increment.getPositionIncrement();
        out.append('\t').append(Base64.getEncoder().encodeToString(term.toString().getBytes(StandardCharsets.UTF_8)))
            .append(',').append(position).append(',').append(offsets.startOffset()).append(',').append(offsets.endOffset());
      }
      tokens.end();
    }
    return out.toString();
  }

  static Query query(String[] p) {
    var term = new Term("body", p[1]);
    return switch (p[0]) {
      case "T" -> new TermQuery(term);
      case "X" -> new PrefixQuery(term);
      case "F" -> new FuzzyQuery(term, Integer.parseInt(p[2]), Integer.parseInt(p[3]),
                                Integer.parseInt(p[4]), Boolean.parseBoolean(p[5]));
      case "P" -> {
        var builder = new PhraseQuery.Builder().setSlop(Integer.parseInt(p[2]));
        var positions = p[3].split(",");
        var terms = p[1].split(" ");
        for (int i = 0; i < terms.length; i++)
          builder.add(new Term("body", terms[i]), Integer.parseInt(positions[i]));
        yield builder.build();
      }
      case "B" -> new BooleanQuery.Builder()
          .add(new BoostQuery(new TermQuery(term), 2.75f), BooleanClause.Occur.SHOULD)
          .add(new TermQuery(new Term("body", p[2])), BooleanClause.Occur.SHOULD)
          .add(new TermQuery(new Term("body", p[3])), BooleanClause.Occur.MUST_NOT).build();
      default -> throw new IllegalArgumentException(p[0]);
    };
  }

  public static void main(String[] args) throws Exception {
    var byId = new Sort(SortField.FIELD_SCORE, new SortField("id_sort", SortField.Type.STRING));
    var policy = new LogDocMergePolicy();
    policy.setMergeFactor(1000);
    try (var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
         var analyzer = new StandardAnalyzer();
         var dir = new ByteBuffersDirectory();
         var writer = new IndexWriter(dir, new IndexWriterConfig(analyzer).setMergePolicy(policy)
               .setMergeScheduler(new SerialMergeScheduler()))) {
      DirectoryReader reader = null;
      IndexSearcher searcher = null;
      String line;
      while ((line = input.readLine()) != null) {
        var p = line.split("\t", -1);
        switch (p[0]) {
          case "A" -> System.out.println(analyze(analyzer, decode(p[1])));
          case "I" -> {
            var doc = new Document();
            doc.add(new StringField("id", p[1], Field.Store.YES));
            doc.add(new SortedDocValuesField("id_sort", new BytesRef(p[1])));
            doc.add(new TextField("body", decode(p[2]), Field.Store.NO));
            writer.addDocument(doc);
          }
          case "D" -> writer.deleteDocuments(new Term("id", p[1]));
          case "C" -> writer.commit();
          case "M" -> writer.forceMerge(1);
          case "R" -> {
            if (reader != null) reader.close();
            reader = DirectoryReader.open(writer);
            searcher = new IndexSearcher(reader);
            searcher.setSimilarity(new BM25Similarity(Float.parseFloat(p[1]), Float.parseFloat(p[2])));
          }
          default -> {
            var stored = reader.storedFields();
            var query = query(p);
            for (var result : new TopDocs[] {
                searcher.search(query, reader.maxDoc()),
                searcher.search(query, reader.maxDoc(), byId, true)}) {
              var out = new StringBuilder("Q");
              for (var hit : result.scoreDocs) {
                out.append('\t').append(stored.document(hit.doc).get("id"))
                   .append(',').append(Float.floatToIntBits(hit.score));
              }
              System.out.println(out);
            }
          }
        }
      }
      if (reader != null) reader.close();
    }
  }
}
