#!/usr/bin/env perl
# bi-oku: tell Claude what is being read. A Claude Code UserPromptSubmit hook.
#
# Reads .bi-oku/now.json (written by the bi-oku extension in the book's
# workspace folder) and prints one short block, which Claude Code adds to the
# prompt as context: the book, the PDF page or EPUB chapter, the selected text
# and the book's notes file. Prints nothing when no book is open in bi-oku or
# the file is older than 12 hours (VS Code may have closed without saying so).
#
# In .claude/settings.json:
#   "UserPromptSubmit": [{ "hooks": [{ "type": "command", "timeout": 10,
#     "command": "perl .claude/tools/bi-oku/hook/now-reading.pl 2>/dev/null || true" }] }]
use strict;
use warnings;
use JSON::PP;
use FindBin;
use File::Basename qw(dirname);

my $dir = $ENV{CLAUDE_PROJECT_DIR} || '.';
my $file = "$dir/.bi-oku/now.json";
exit 0 unless -f $file && -M $file < 0.5;

my $now = eval {
  open my $fh, '<:raw', $file or die;
  local $/;
  decode_json(<$fh>);
} or exit 0;
exit 0 unless $now->{open} && $now->{book};

binmode STDOUT, ':encoding(UTF-8)';
my $max = 2000;   # characters of selected text passed on
my @out = ("[bi-oku] Reading now in the bi-oku reader: $now->{book}");

if (($now->{format} // '') eq 'pdf') {
  push @out, "Position: PDF page " . ($now->{page} // '?')
    . ($now->{pages} ? " of $now->{pages}" : '') . " (PDF pages, not printed page numbers)";
} else {
  my $ch = $now->{chapterTitle} || $now->{chapter};
  push @out, "Position: " . ($ch ? "chapter \"$ch\"" : 'chapter not known yet')
    . ($now->{chapter} ? " (file $now->{chapter})" : '')
    . (defined $now->{progress} ? ", $now->{progress}% into the book" : '');
}

if (my $s = $now->{selection}) {
  my $text = $s->{text} // '';
  $text = substr($text, 0, $max) . ' […]' if length $text > $max;
  my $where = defined $s->{page} ? "page $s->{page}"
            : 'chapter "' . ($s->{chapterTitle} || $s->{chapter} || '?') . '"'
              . ($s->{chapter} ? " (file $s->{chapter})" : '');
  push @out, "Selected text ($where): \"$text\"";
} else {
  push @out, "No text selected.";
}

my $readme = dirname($FindBin::Bin) . '/README.md';
push @out, "Highlights and notes for this book: $now->{notes} (its format is in $readme)."
  if $now->{notes};
print join("\n", @out), "\n";
