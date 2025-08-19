import { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Progress } from '@/components/ui/progress';
import { Badge } from '@/components/ui/badge';
import { CheckCircleIcon, ExclamationCircleIcon, LinkIcon, SparklesIcon } from '@heroicons/react/24/outline';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/queryClient';

interface UrlIngestionModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface IngestionPhase {
  phase: string;
  progress: number;
  status: 'pending' | 'active' | 'complete' | 'error';
}

export function UrlIngestionModal({ isOpen, onClose }: UrlIngestionModalProps) {
  const [url, setUrl] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [phases, setPhases] = useState<IngestionPhase[]>([
    { phase: 'Fetching', progress: 0, status: 'pending' },
    { phase: 'Parsing', progress: 0, status: 'pending' },
    { phase: 'Enriching', progress: 0, status: 'pending' },
    { phase: 'Classifying', progress: 0, status: 'pending' },
  ]);
  const [currentMessage, setCurrentMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [isIngesting, setIsIngesting] = useState(false);
  
  const queryClient = useQueryClient();

  // Start ingestion mutation
  const startIngestion = useMutation({
    mutationFn: async (url: string) => {
      const response = await apiRequest('POST', '/api/ingest', { url });
      return response.json() as Promise<{ jobId: string; status: string }>;
    },
    onSuccess: (data) => {
      setJobId(data.jobId);
      setIsIngesting(true);
      connectToSSE(data.jobId);
    },
    onError: (error: any) => {
      setError(error.message || 'Failed to start ingestion');
      setIsIngesting(false);
    }
  });

  // Connect to SSE stream for real-time updates
  const connectToSSE = (jobId: string) => {
    const eventSource = new EventSource(`/api/ingest/${jobId}/stream`);
    
    eventSource.addEventListener('phase', (event) => {
      const data = JSON.parse(event.data);
      setCurrentMessage(data.phase);
      
      // Update phase status
      setPhases(prev => prev.map(p => {
        if (p.phase === data.phase.split(' ')[0]) {
          return { ...p, status: 'active', progress: 50 };
        }
        // Mark previous phases as complete
        const currentIndex = prev.findIndex(ph => ph.phase === data.phase.split(' ')[0]);
        const thisIndex = prev.findIndex(ph => ph.phase === p.phase);
        if (thisIndex < currentIndex) {
          return { ...p, status: 'complete', progress: 100 };
        }
        return p;
      }));
    });

    eventSource.addEventListener('progress', (event) => {
      const data = JSON.parse(event.data);
      setCurrentMessage(data.msg || '');
    });

    eventSource.addEventListener('complete', (event) => {
      const data = JSON.parse(event.data);
      setResult(data.item);
      setIsIngesting(false);
      setPhases(prev => prev.map(p => ({ ...p, status: 'complete', progress: 100 })));
      queryClient.invalidateQueries({ queryKey: ['/api/knowledge-items'] });
      eventSource.close();
    });

    eventSource.addEventListener('error', (event: MessageEvent) => {
      const data = JSON.parse(event.data);
      setError(data.message || 'An error occurred during ingestion');
      setIsIngesting(false);
      eventSource.close();
    });

    eventSource.addEventListener('end', () => {
      eventSource.close();
    });

    eventSource.onerror = () => {
      setError('Connection lost. Please try again.');
      setIsIngesting(false);
      eventSource.close();
    };
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!url) return;
    
    setError(null);
    setResult(null);
    setPhases([
      { phase: 'Fetching', progress: 0, status: 'pending' },
      { phase: 'Parsing', progress: 0, status: 'pending' },
      { phase: 'Enriching', progress: 0, status: 'pending' },
      { phase: 'Classifying', progress: 0, status: 'pending' },
    ]);
    
    startIngestion.mutate(url);
  };

  const handleClose = () => {
    if (!isIngesting) {
      setUrl('');
      setJobId(null);
      setPhases([
        { phase: 'Fetching', progress: 0, status: 'pending' },
        { phase: 'Parsing', progress: 0, status: 'pending' },
        { phase: 'Enriching', progress: 0, status: 'pending' },
        { phase: 'Classifying', progress: 0, status: 'pending' },
      ]);
      setCurrentMessage('');
      setError(null);
      setResult(null);
      setIsIngesting(false);
      onClose();
    }
  };

  // Calculate overall progress
  const overallProgress = phases.reduce((acc, phase) => acc + phase.progress, 0) / phases.length;

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SparklesIcon className="w-5 h-5 text-purple-500" />
            Add Source from URL
          </DialogTitle>
          <DialogDescription>
            Paste a URL to automatically extract and enrich all metadata fields using AI
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="url">URL</Label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <LinkIcon className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input
                  id="url"
                  type="url"
                  placeholder="https://example.com/article"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  disabled={isIngesting}
                  className="pl-10"
                  required
                />
              </div>
              <Button type="submit" disabled={isIngesting || !url}>
                {isIngesting ? 'Processing...' : 'Enrich'}
              </Button>
            </div>
          </div>

          {/* Progress Phases */}
          {(isIngesting || result) && (
            <div className="space-y-3">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium">Progress</span>
                <span className="text-sm text-gray-500">{Math.round(overallProgress)}%</span>
              </div>
              <Progress value={overallProgress} className="h-2" />
              
              <div className="grid grid-cols-2 gap-2">
                {phases.map((phase) => (
                  <div 
                    key={phase.phase}
                    className={`flex items-center gap-2 p-2 rounded-lg border ${
                      phase.status === 'complete' ? 'bg-green-50 border-green-200' :
                      phase.status === 'active' ? 'bg-blue-50 border-blue-200' :
                      'bg-gray-50 border-gray-200'
                    }`}
                  >
                    {phase.status === 'complete' ? (
                      <CheckCircleIcon className="w-4 h-4 text-green-500" />
                    ) : phase.status === 'active' ? (
                      <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <div className="w-4 h-4 border-2 border-gray-300 rounded-full" />
                    )}
                    <span className={`text-sm ${
                      phase.status === 'complete' ? 'text-green-700' :
                      phase.status === 'active' ? 'text-blue-700' :
                      'text-gray-500'
                    }`}>
                      {phase.phase}
                    </span>
                  </div>
                ))}
              </div>

              {currentMessage && (
                <div className="text-sm text-gray-600 bg-gray-50 p-2 rounded">
                  {currentMessage}
                </div>
              )}
            </div>
          )}

          {/* Error Display */}
          {error && (
            <Alert variant="destructive">
              <ExclamationCircleIcon className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {/* Success Result */}
          {result && (
            <Alert className="border-green-200 bg-green-50">
              <CheckCircleIcon className="h-4 w-4 text-green-600" />
              <AlertDescription className="text-green-800">
                <div className="font-medium mb-2">Successfully enriched!</div>
                <div className="space-y-1 text-sm">
                  <div><strong>Title:</strong> {result.name}</div>
                  <div><strong>Category:</strong> {result.category}</div>
                  {result.tags && result.tags.length > 0 && (
                    <div className="flex items-start gap-2">
                      <strong>Tags:</strong>
                      <div className="flex flex-wrap gap-1">
                        {result.tags.slice(0, 5).map((tag: string, idx: number) => (
                          <Badge key={idx} variant="secondary" className="text-xs">
                            {tag}
                          </Badge>
                        ))}
                        {result.tags.length > 5 && (
                          <Badge variant="outline" className="text-xs">
                            +{result.tags.length - 5} more
                          </Badge>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      <SparklesIcon className="w-3 h-3 mr-1" />
                      AI Enriched
                    </Badge>
                    {result.enrichmentConfidence && (
                      <Badge variant="outline" className="text-xs">
                        Confidence: {Math.round(Object.values(result.enrichmentConfidence).reduce((a: number, b: any) => a + b, 0) / Object.values(result.enrichmentConfidence).length * 100)}%
                      </Badge>
                    )}
                  </div>
                </div>
              </AlertDescription>
            </Alert>
          )}
        </form>

        <DialogFooter>
          {result ? (
            <div className="flex gap-2 w-full">
              <Button 
                variant="outline" 
                onClick={() => {
                  setUrl('');
                  setResult(null);
                  setPhases([
                    { phase: 'Fetching', progress: 0, status: 'pending' },
                    { phase: 'Parsing', progress: 0, status: 'pending' },
                    { phase: 'Enriching', progress: 0, status: 'pending' },
                    { phase: 'Classifying', progress: 0, status: 'pending' },
                  ]);
                }}
                className="flex-1"
              >
                Add Another
              </Button>
              <Button onClick={handleClose} className="flex-1">
                Done
              </Button>
            </div>
          ) : (
            <Button variant="outline" onClick={handleClose} disabled={isIngesting}>
              Cancel
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}