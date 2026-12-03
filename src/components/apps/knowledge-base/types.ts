export interface ArticleListItem {
  id: string;
  articleId: string;
  title: string;
  category: string;
  symptoms: string;
  isDraft: boolean;
  lastUpdated: string;
  isBookmarked: boolean;
}

export interface ArticleDetail extends ArticleListItem {
  prerequisites: string | null;
  procedure: string;
  commands: string | null;
  expectedResults: string | null;
  alternatives: string | null;
  escalationCriteria: string | null;
  ticketLinks: { ticket: { id: string; number: string; shortDescription: string; status: string } }[];
}
